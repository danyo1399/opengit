/**
 * Activity-log inspector modal/drawer for persisted Bot AI exchanges.
 *
 * Lazily fetches one `BotAiExchangeDetail` by opaque id and renders:
 * - Overview metadata, HTTP attempts, and request/response size + token totals
 * - Structured Request view grouped by source (system sections, AGENTS.md/context
 *   files, persona/origin additions, rules/skills, tool declarations, messages
 *   with user-prompt additions)
 * - Structured Response view (assistant text, thinking, tool calls with full
 *   arguments, transcript tool results, usage, stop reason, errors)
 * - Complete untruncated Raw JSON views with search, copy, and JSON download.
 */
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Image as ImageIcon,
  Search,
  X,
} from 'lucide-react'
import {
  buildExchangeDownloadJson,
  exchangeDownloadFilename,
  formatAiExchangeSourceLabel,
  formatElidedImageBytes,
  parseExchangeForInspector,
  safeFormatJson,
  type BotAiExchangeDetail,
  type BotAiExchangeElidedImage,
  type InspectorMessage,
  type InspectorSystemGroup,
  type InspectorSystemSection,
  type InspectorToolDeclaration,
} from '@shared/botAiExchanges'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { fullDateTime } from '@renderer/util/format'

export type InspectorTab = 'request' | 'response' | 'raw'

const GROUP_META: ReadonlyArray<{ group: InspectorSystemGroup; title: string; testId: string }> = [
  { group: 'system', title: 'System prompt sections', testId: 'ai-inspector-group-system' },
  { group: 'context_files', title: 'AGENTS.md & context files', testId: 'ai-inspector-group-context' },
  { group: 'persona_origin', title: 'Persona & origin additions', testId: 'ai-inspector-group-persona' },
  { group: 'rules_skills', title: 'Rules & skills guidance', testId: 'ai-inspector-group-rules' },
]

function formatSizeBadge(chars: number, estTokens: number): string {
  return `${chars.toLocaleString()} chars · ~${estTokens.toLocaleString()} tok`
}

function countOccurrences(haystack: string, needleLower: string): number {
  if (!needleLower || !haystack) return 0
  const lower = haystack.toLowerCase()
  let count = 0
  let pos = 0
  while (true) {
    const found = lower.indexOf(needleLower, pos)
    if (found < 0) break
    count++
    pos = found + needleLower.length
  }
  return count
}

function renderHighlightedText(text: string, queryLower: string): ReactNode {
  if (!queryLower || !text) return text
  const lower = text.toLowerCase()
  const parts: ReactNode[] = []
  let cursor = 0
  let key = 0
  while (cursor < text.length) {
    const idx = lower.indexOf(queryLower, cursor)
    if (idx < 0) {
      parts.push(text.slice(cursor))
      break
    }
    if (idx > cursor) parts.push(text.slice(cursor, idx))
    parts.push(
      <mark key={key++} className="og-ai-inspector__mark">
        {text.slice(idx, idx + queryLower.length)}
      </mark>,
    )
    cursor = idx + queryLower.length
  }
  return parts
}

function ElidedImageChip({ image }: { image: BotAiExchangeElidedImage }) {
  return (
    <div className="og-ai-inspector__image-elided" data-testid="ai-inspector-elided-image">
      <ImageIcon size={13} aria-hidden />
      <span>
        Image elided · <code>{image.mimeType}</code> · {formatElidedImageBytes(image.bytes)} ·{' '}
        <code>sha256:{image.sha256.slice(0, 16)}…</code>
        {image.label ? ` · ${image.label}` : ''}
      </span>
    </div>
  )
}

interface CollapsibleCardProps {
  id: string
  title: ReactNode
  subtitle?: string
  badge?: string
  copyValue?: string
  copyLabel?: string
  open: boolean
  onToggle: (id: string) => void
  onCopy: (text: string, label: string) => void
  testId?: string
  children: ReactNode
}

function CollapsibleCard({
  id,
  title,
  subtitle,
  badge,
  copyValue,
  copyLabel,
  open,
  onToggle,
  onCopy,
  testId,
  children,
}: CollapsibleCardProps) {
  return (
    <div className="og-ai-inspector__card" data-testid={testId}>
      <div className="og-ai-inspector__card-head">
        <button
          type="button"
          className="og-ai-inspector__card-toggle"
          aria-expanded={open}
          onClick={() => onToggle(id)}
        >
          {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          <span className="og-ai-inspector__card-title">{title}</span>
          {subtitle && <span className="og-ai-inspector__card-subtitle og-truncate" title={subtitle}>{subtitle}</span>}
        </button>
        {badge && <span className="og-ai-inspector__size mono">{badge}</span>}
        {copyValue !== undefined && (
          <IconButton
            icon={Copy}
            size="sm"
            label={`Copy ${copyLabel ?? 'section'}`}
            tip={`Copy ${copyLabel ?? 'section'}`}
            onClick={() => onCopy(copyValue, copyLabel ?? 'Section')}
          />
        )}
      </div>
      {open && <div className="og-ai-inspector__card-body">{children}</div>}
    </div>
  )
}

export interface BotAiExchangeInspectorContentProps {
  detail: BotAiExchangeDetail
  initialTab?: InspectorTab
  initialSearch?: string
  onCopyText?: (text: string, label: string) => void
  onDownloadJson?: (filename: string, content: string) => void
  onClose?: () => void
}

/** Pure inspectable body (also directly renderable in unit tests). */
export function BotAiExchangeInspectorContent({
  detail,
  initialTab = 'request',
  initialSearch = '',
  onCopyText,
  onDownloadJson,
  onClose,
}: BotAiExchangeInspectorContentProps) {
  const [tab, setTab] = useState<InspectorTab>(initialTab)
  const [search, setSearch] = useState(initialSearch)
  const [openMap, setOpenMap] = useState<Record<string, boolean>>({})
  const [defaultExpanded, setDefaultExpanded] = useState(true)

  const parsed = useMemo(() => parseExchangeForInspector(detail), [detail])
  const rawProviderJson = useMemo(() => safeFormatJson(detail.providerPayload, 2), [detail.providerPayload])
  const rawCanonicalJson = useMemo(() => safeFormatJson(detail.canonicalContext, 2), [detail.canonicalContext])
  const rawResponseJson = useMemo(() => safeFormatJson(detail.response, 2), [detail.response])
  const downloadJson = useMemo(() => buildExchangeDownloadJson(detail), [detail])

  const queryLower = search.trim().toLowerCase()

  const searchMatches = useMemo(() => {
    if (!queryLower) return 0
    if (tab === 'raw') {
      return (
        countOccurrences(rawProviderJson, queryLower) +
        countOccurrences(rawCanonicalJson, queryLower) +
        countOccurrences(rawResponseJson, queryLower)
      )
    }
    if (tab === 'response') {
      let total = 0
      for (const b of parsed.response.thinkingBlocks) total += countOccurrences(b.text, queryLower)
      for (const b of parsed.response.textBlocks) total += countOccurrences(b.text, queryLower)
      for (const tc of parsed.response.toolCalls) {
        total += countOccurrences(tc.name, queryLower) + countOccurrences(tc.argumentsJson, queryLower)
      }
      if (parsed.response.errorMessage) total += countOccurrences(parsed.response.errorMessage, queryLower)
      for (const tr of parsed.transcriptToolResults) total += countOccurrences(tr.rawText, queryLower)
      return total
    }
    let total = 0
    for (const sec of parsed.systemSections) {
      total += countOccurrences(sec.title, queryLower) + countOccurrences(sec.text, queryLower)
    }
    for (const tool of parsed.tools) {
      total +=
        countOccurrences(tool.name, queryLower) +
        countOccurrences(tool.description, queryLower) +
        countOccurrences(tool.parametersJson, queryLower)
    }
    for (const msg of parsed.messages) {
      total += countOccurrences(msg.role, queryLower) + countOccurrences(msg.rawText, queryLower)
    }
    return total
  }, [tab, queryLower, parsed, rawProviderJson, rawCanonicalJson, rawResponseJson])

  const isOpen = (id: string, matchedBySearch = false): boolean => {
    if (queryLower && matchedBySearch) return true
    if (id in openMap) return Boolean(openMap[id])
    return defaultExpanded
  }

  const toggleCard = (id: string) => {
    setOpenMap((current) => ({ ...current, [id]: !isOpen(id) }))
  }

  const expandAll = () => {
    setDefaultExpanded(true)
    setOpenMap({})
  }

  const collapseAll = () => {
    setDefaultExpanded(false)
    setOpenMap({})
  }

  const handleCopy = (text: string, label: string) => {
    if (onCopyText) {
      onCopyText(text, label)
    } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => undefined)
    }
  }

  const handleDownload = () => {
    const filename = exchangeDownloadFilename(detail)
    if (onDownloadJson) {
      onDownloadJson(filename, downloadJson)
      return
    }
    const blob = new Blob([downloadJson], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const sectionMatches = (sec: InspectorSystemSection): boolean =>
    !queryLower ||
    sec.title.toLowerCase().includes(queryLower) ||
    (sec.subtitle?.toLowerCase().includes(queryLower) ?? false) ||
    sec.text.toLowerCase().includes(queryLower)

  const toolMatches = (tool: InspectorToolDeclaration): boolean =>
    !queryLower ||
    tool.name.toLowerCase().includes(queryLower) ||
    tool.description.toLowerCase().includes(queryLower) ||
    tool.parametersJson.toLowerCase().includes(queryLower)

  const messageMatches = (msg: InspectorMessage): boolean =>
    !queryLower ||
    msg.role.toLowerCase().includes(queryLower) ||
    (msg.toolName?.toLowerCase().includes(queryLower) ?? false) ||
    msg.rawText.toLowerCase().includes(queryLower)

  const filteredTools = parsed.tools.filter(toolMatches)
  const filteredMessages = parsed.messages.filter(messageMatches)

  const modelSummary =
    detail.provider && detail.model
      ? `${detail.provider}/${detail.model}`
      : detail.model || detail.provider || '—'

  return (
    <div className="og-ai-inspector" data-testid="ai-exchange-inspector">
      <div className="og-ai-inspector__header">
        <div className="og-ai-inspector__title-row">
          <h2 className="og-ai-inspector__title">AI Request Inspector</h2>
          <span className="og-ai-inspector__pill" data-testid="ai-inspector-source">
            {formatAiExchangeSourceLabel(detail.source)}
          </span>
          <span
            className={cx(
              'og-ai-inspector__pill',
              detail.status === 'ok' && 'og-ai-inspector__pill--ok',
              detail.status === 'error' && 'og-ai-inspector__pill--error',
              detail.status === 'aborted' && 'og-ai-inspector__pill--warn',
            )}
            data-testid="ai-inspector-status"
          >
            {detail.status}
          </span>
        </div>
        <div className="og-ai-inspector__actions">
          <Button
            size="sm"
            onClick={() => handleCopy(downloadJson, 'Exchange JSON')}
            data-testid="ai-inspector-copy-json"
          >
            <Copy size={13} aria-hidden /> Copy JSON
          </Button>
          <Button size="sm" onClick={handleDownload} data-testid="ai-inspector-download-json">
            <Download size={13} aria-hidden /> Download JSON
          </Button>
          {onClose && (
            <IconButton
              icon={X}
              size="sm"
              label="Close inspector"
              tip="Close (Esc)"
              onClick={onClose}
              data-testid="ai-inspector-close"
            />
          )}
        </div>
      </div>

      <div className="og-ai-inspector__overview" data-testid="ai-inspector-overview">
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Bot</span>
          <span className="og-ai-inspector__stat-value">{detail.botName || detail.botId}</span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Time</span>
          <span className="og-ai-inspector__stat-value mono">{fullDateTime(detail.createdAt)}</span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Model</span>
          <span className="og-ai-inspector__stat-value mono">{modelSummary}</span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">API / Reasoning</span>
          <span className="og-ai-inspector__stat-value mono">
            {detail.api || '—'} · {detail.reasoningLevel || 'off'}
          </span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Duration</span>
          <span className="og-ai-inspector__stat-value mono">{Math.max(0, Math.round(detail.durationMs))} ms</span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">HTTP attempts</span>
          <span className="og-ai-inspector__stat-value mono" data-testid="ai-inspector-attempts">
            {detail.httpStatuses.length > 0
              ? detail.httpStatuses
                  .map((a) => `#${a.attempt}: ${a.status ?? 'err'}${a.error ? ` (${a.error})` : ''}`)
                  .join(', ')
              : '—'}
          </span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Messages / Tools</span>
          <span className="og-ai-inspector__stat-value mono">
            {detail.messageCount} msgs · {detail.toolCount} tools
          </span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Request size</span>
          <span className="og-ai-inspector__stat-value mono" data-testid="ai-inspector-request-size">
            {formatSizeBadge(detail.requestChars, detail.requestEstTokens)}
          </span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Response size</span>
          <span className="og-ai-inspector__stat-value mono" data-testid="ai-inspector-response-size">
            {formatSizeBadge(detail.responseChars, detail.responseEstTokens)}
          </span>
        </div>
      </div>

      <div className="og-ai-inspector__toolbar">
        <SegmentedControl
          label="Inspector view"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'request', label: 'Request' },
            { value: 'response', label: 'Response' },
            { value: 'raw', label: 'Raw JSON' },
          ]}
        />
        <div className="og-ai-inspector__search-wrap">
          <Search className="og-ai-inspector__search-icon" size={14} aria-hidden />
          <input
            className="og-input og-ai-inspector__search"
            placeholder="Search inside exchange…"
            aria-label="Search inside exchange"
            data-testid="ai-inspector-search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {queryLower && (
            <span className="og-ai-inspector__match-count mono" data-testid="ai-inspector-match-count">
              {searchMatches} {searchMatches === 1 ? 'match' : 'matches'}
            </span>
          )}
        </div>
        <Button size="sm" onClick={expandAll} data-testid="ai-inspector-expand-all">
          Expand all
        </Button>
        <Button size="sm" onClick={collapseAll} data-testid="ai-inspector-collapse-all">
          Collapse all
        </Button>
      </div>

      <div className="og-ai-inspector__body">
        {tab === 'request' && (
          <div className="og-ai-inspector__section-stack" data-testid="ai-inspector-request">
            {GROUP_META.map(({ group, title, testId }) => {
              const items = parsed.systemSections.filter((s) => s.group === group && sectionMatches(s))
              if (items.length === 0) return null
              const groupChars = items.reduce((sum, s) => sum + s.chars, 0)
              const groupTokens = items.reduce((sum, s) => sum + s.estTokens, 0)
              return (
                <section key={group} className="og-ai-inspector__group" data-testid={testId}>
                  <div className="og-ai-inspector__group-head">
                    <h3>{title}</h3>
                    <span className="og-ai-inspector__size mono">{formatSizeBadge(groupChars, groupTokens)}</span>
                  </div>
                  {items.map((sec) => (
                    <CollapsibleCard
                      key={sec.id}
                      id={sec.id}
                      title={sec.title}
                      subtitle={sec.subtitle}
                      badge={formatSizeBadge(sec.chars, sec.estTokens)}
                      copyValue={sec.text}
                      copyLabel={sec.title}
                      open={isOpen(sec.id, Boolean(queryLower))}
                      onToggle={toggleCard}
                      onCopy={handleCopy}
                    >
                      {sec.subSections && sec.subSections.length > 0 && (
                        <div className="og-ai-inspector__subsection-summary">
                          {sec.subSections.map((sub) => (
                            <span key={sub.id} className="og-ai-inspector__sub-pill mono">
                              {sub.title}: {sub.chars.toLocaleString()} chars (~{sub.estTokens.toLocaleString()} tok)
                            </span>
                          ))}
                        </div>
                      )}
                      <pre className="og-ai-inspector__code selectable">
                        {renderHighlightedText(sec.text, queryLower)}
                      </pre>
                    </CollapsibleCard>
                  ))}
                </section>
              )
            })}

            {filteredTools.length > 0 && (
              <section className="og-ai-inspector__group" data-testid="ai-inspector-tools">
                <div className="og-ai-inspector__group-head">
                  <h3>Tool declarations ({filteredTools.length})</h3>
                  <span className="og-ai-inspector__size mono">
                    {formatSizeBadge(
                      filteredTools.reduce((s, t) => s + t.totalChars, 0),
                      filteredTools.reduce((s, t) => s + t.estTokens, 0),
                    )}
                  </span>
                </div>
                {filteredTools.map((tool) => {
                  const cardId = `tool:${tool.name}`
                  const copyBundle = `${tool.name}\n\n${tool.description}\n\n${tool.parametersJson}`
                  return (
                    <CollapsibleCard
                      key={tool.name}
                      id={cardId}
                      title={<code className="og-ai-inspector__tool-name">{tool.name}</code>}
                      subtitle={`desc ${tool.descriptionChars.toLocaleString()} chars · schema ${tool.parametersChars.toLocaleString()} chars`}
                      badge={formatSizeBadge(tool.totalChars, tool.estTokens)}
                      copyValue={copyBundle}
                      copyLabel={`tool ${tool.name}`}
                      open={isOpen(cardId, Boolean(queryLower))}
                      onToggle={toggleCard}
                      onCopy={handleCopy}
                    >
                      {tool.description && (
                        <pre className="og-ai-inspector__code selectable">
                          {renderHighlightedText(tool.description, queryLower)}
                        </pre>
                      )}
                      <div className="og-ai-inspector__sublabel">
                        Parameters schema ({tool.parametersChars.toLocaleString()} chars)
                      </div>
                      <pre className="og-ai-inspector__code selectable">
                        {renderHighlightedText(tool.parametersJson, queryLower)}
                      </pre>
                    </CollapsibleCard>
                  )
                })}
              </section>
            )}

            <section className="og-ai-inspector__group" data-testid="ai-inspector-messages">
              <div className="og-ai-inspector__group-head">
                <h3>Messages ({filteredMessages.length})</h3>
                <span className="og-ai-inspector__size mono">
                  {formatSizeBadge(
                    filteredMessages.reduce((s, m) => s + m.totalChars, 0),
                    filteredMessages.reduce((s, m) => s + m.estTokens, 0),
                  )}
                </span>
              </div>
              {filteredMessages.length === 0 ? (
                <EmptyState title={queryLower ? 'No messages match the search' : 'No conversation messages captured'} />
              ) : (
                filteredMessages.map((msg) => {
                  const roleLabel =
                    msg.role === 'toolResult' || msg.role === 'tool'
                      ? `${msg.role}${msg.toolName ? `: ${msg.toolName}` : ''}${msg.isError ? ' (error)' : ''}`
                      : msg.role
                  const hasPromptAdditions =
                    msg.promptAdditions &&
                    msg.promptAdditions.length > 0 &&
                    msg.promptAdditions.some((a) => a.kind !== 'user_text')
                  return (
                    <CollapsibleCard
                      key={msg.id}
                      id={msg.id}
                      title={
                        <span className="og-ai-inspector__role-heading">
                          <span className={cx('og-ai-inspector__role-badge', `og-ai-inspector__role-badge--${msg.role}`)}>
                            {roleLabel}
                          </span>
                          <span className="og-faint mono">#{msg.index + 1}</span>
                        </span>
                      }
                      subtitle={msg.toolCallId ? `call: ${msg.toolCallId}` : undefined}
                      badge={formatSizeBadge(msg.totalChars, msg.estTokens)}
                      copyValue={msg.rawText}
                      copyLabel={`${roleLabel} message #${msg.index + 1}`}
                      open={isOpen(msg.id, Boolean(queryLower))}
                      onToggle={toggleCard}
                      onCopy={handleCopy}
                    >
                      {hasPromptAdditions && msg.promptAdditions ? (
                        <div className="og-ai-inspector__additions" data-testid="ai-inspector-prompt-additions">
                          {msg.promptAdditions.map((part) => (
                            <div key={part.id} className="og-ai-inspector__addition-block">
                              <div className="og-ai-inspector__addition-head">
                                <span className="og-ai-inspector__addition-label">{part.label}</span>
                                <span className="og-ai-inspector__size mono">
                                  {formatSizeBadge(part.chars, part.estTokens)}
                                </span>
                                <IconButton
                                  icon={Copy}
                                  size="sm"
                                  label={`Copy ${part.label}`}
                                  tip={`Copy ${part.label}`}
                                  onClick={() => handleCopy(part.text, part.label)}
                                />
                              </div>
                              <pre className="og-ai-inspector__code selectable">
                                {renderHighlightedText(part.text, queryLower)}
                              </pre>
                            </div>
                          ))}
                          {msg.blocks
                            .filter((b): b is Extract<InspectorMessage['blocks'][number], { kind: 'image_elided' }> => b.kind === 'image_elided')
                            .map((b, idx) => (
                              <ElidedImageChip key={idx} image={b.image} />
                            ))}
                        </div>
                      ) : (
                        <div className="og-ai-inspector__blocks">
                          {msg.blocks.map((block, idx) => (
                            <Fragment key={idx}>
                              {block.kind === 'text' && (
                                <pre className="og-ai-inspector__code selectable">
                                  {renderHighlightedText(block.text, queryLower)}
                                </pre>
                              )}
                              {block.kind === 'thinking' && (
                                <div className="og-ai-inspector__thinking">
                                  <div className="og-ai-inspector__sublabel">
                                    Thinking ({formatSizeBadge(block.chars, block.estTokens)})
                                  </div>
                                  <pre className="og-ai-inspector__code selectable">
                                    {renderHighlightedText(block.text, queryLower)}
                                  </pre>
                                </div>
                              )}
                              {block.kind === 'tool_call' && (
                                <div className="og-ai-inspector__toolcall">
                                  <div className="og-ai-inspector__sublabel">
                                    Tool call: <code>{block.name}</code>
                                    {block.id ? ` (${block.id})` : ''} · {formatSizeBadge(block.chars, block.estTokens)}
                                  </div>
                                  <pre className="og-ai-inspector__code selectable">
                                    {renderHighlightedText(block.argumentsJson, queryLower)}
                                  </pre>
                                </div>
                              )}
                              {block.kind === 'image_elided' && <ElidedImageChip image={block.image} />}
                            </Fragment>
                          ))}
                        </div>
                      )}
                    </CollapsibleCard>
                  )
                })
              )}
            </section>
          </div>
        )}

        {tab === 'response' && (
          <div className="og-ai-inspector__section-stack" data-testid="ai-inspector-response">
            <div className="og-ai-inspector__meta-row">
              <span>
                Stop reason: <code data-testid="ai-inspector-stop-reason">{parsed.response.stopReason ?? '—'}</code>
              </span>
              {parsed.response.responseModel && (
                <span>
                  Response model: <code>{parsed.response.responseModel}</code>
                </span>
              )}
              {parsed.response.responseId && (
                <span>
                  Response ID: <code>{parsed.response.responseId}</code>
                </span>
              )}
            </div>

            {parsed.response.usage && (
              <section className="og-ai-inspector__group" data-testid="ai-inspector-usage">
                <div className="og-ai-inspector__group-head">
                  <h3>Usage</h3>
                </div>
                <div className="og-ai-inspector__usage-grid mono">
                  {parsed.response.usage.input !== undefined && (
                    <span>Input: {parsed.response.usage.input.toLocaleString()}</span>
                  )}
                  {parsed.response.usage.output !== undefined && (
                    <span>Output: {parsed.response.usage.output.toLocaleString()}</span>
                  )}
                  {parsed.response.usage.cacheRead !== undefined && (
                    <span>Cache read: {parsed.response.usage.cacheRead.toLocaleString()}</span>
                  )}
                  {parsed.response.usage.cacheWrite !== undefined && (
                    <span>Cache write: {parsed.response.usage.cacheWrite.toLocaleString()}</span>
                  )}
                  {parsed.response.usage.reasoning !== undefined && (
                    <span>Reasoning: {parsed.response.usage.reasoning.toLocaleString()}</span>
                  )}
                  {parsed.response.usage.totalTokens !== undefined && (
                    <span>Total: {parsed.response.usage.totalTokens.toLocaleString()}</span>
                  )}
                  {parsed.response.usage.cost?.total !== undefined && (
                    <span>Cost: ${parsed.response.usage.cost.total.toFixed(6)}</span>
                  )}
                </div>
              </section>
            )}

            {(detail.error || parsed.response.errorMessage) && (
              <div className="og-ai-inspector__error-box selectable" data-testid="ai-inspector-error">
                <strong>{detail.status === 'aborted' ? 'Aborted' : 'Error'}:</strong>{' '}
                {renderHighlightedText(parsed.response.errorMessage || detail.error || '', queryLower)}
              </div>
            )}

            {parsed.response.thinkingBlocks.length > 0 && (
              <section className="og-ai-inspector__group" data-testid="ai-inspector-thinking">
                <div className="og-ai-inspector__group-head">
                  <h3>Thinking ({parsed.response.thinkingBlocks.length})</h3>
                </div>
                {parsed.response.thinkingBlocks.map((block, idx) => {
                  const id = `resp-thinking-${idx}`
                  return (
                    <CollapsibleCard
                      key={id}
                      id={id}
                      title={`Thinking block #${idx + 1}`}
                      badge={formatSizeBadge(block.chars, block.estTokens)}
                      copyValue={block.text}
                      copyLabel={`Thinking #${idx + 1}`}
                      open={isOpen(id, Boolean(queryLower))}
                      onToggle={toggleCard}
                      onCopy={handleCopy}
                    >
                      <pre className="og-ai-inspector__code selectable">
                        {renderHighlightedText(block.text, queryLower)}
                      </pre>
                    </CollapsibleCard>
                  )
                })}
              </section>
            )}

            {parsed.response.textBlocks.length > 0 && (
              <section className="og-ai-inspector__group" data-testid="ai-inspector-assistant-text">
                <div className="og-ai-inspector__group-head">
                  <h3>Assistant text ({parsed.response.textBlocks.length})</h3>
                </div>
                {parsed.response.textBlocks.map((block, idx) => {
                  const id = `resp-text-${idx}`
                  return (
                    <CollapsibleCard
                      key={id}
                      id={id}
                      title={`Text block #${idx + 1}`}
                      badge={formatSizeBadge(block.chars, block.estTokens)}
                      copyValue={block.text}
                      copyLabel={`Assistant text #${idx + 1}`}
                      open={isOpen(id, Boolean(queryLower))}
                      onToggle={toggleCard}
                      onCopy={handleCopy}
                    >
                      <pre className="og-ai-inspector__code selectable">
                        {renderHighlightedText(block.text, queryLower)}
                      </pre>
                    </CollapsibleCard>
                  )
                })}
              </section>
            )}

            {parsed.response.toolCalls.length > 0 && (
              <section className="og-ai-inspector__group" data-testid="ai-inspector-tool-calls">
                <div className="og-ai-inspector__group-head">
                  <h3>Tool calls ({parsed.response.toolCalls.length})</h3>
                </div>
                {parsed.response.toolCalls.map((call, idx) => {
                  const id = `resp-call-${idx}`
                  return (
                    <CollapsibleCard
                      key={id}
                      id={id}
                      title={<code className="og-ai-inspector__tool-name">{call.name}</code>}
                      subtitle={call.id ? `id: ${call.id}` : undefined}
                      badge={formatSizeBadge(call.chars, call.estTokens)}
                      copyValue={call.argumentsJson}
                      copyLabel={`Tool call ${call.name} arguments`}
                      open={isOpen(id, Boolean(queryLower))}
                      onToggle={toggleCard}
                      onCopy={handleCopy}
                    >
                      <pre className="og-ai-inspector__code selectable">
                        {renderHighlightedText(call.argumentsJson, queryLower)}
                      </pre>
                    </CollapsibleCard>
                  )
                })}
              </section>
            )}

            {parsed.response.elidedImages.length > 0 && (
              <section className="og-ai-inspector__group">
                <div className="og-ai-inspector__group-head">
                  <h3>Response images ({parsed.response.elidedImages.length})</h3>
                </div>
                {parsed.response.elidedImages.map((img, idx) => (
                  <ElidedImageChip key={idx} image={img} />
                ))}
              </section>
            )}

            {parsed.transcriptToolResults.length > 0 && (
              <section className="og-ai-inspector__group" data-testid="ai-inspector-transcript-tool-results">
                <div className="og-ai-inspector__group-head">
                  <h3>Tool results visible in transcript ({parsed.transcriptToolResults.length})</h3>
                </div>
                {parsed.transcriptToolResults.map((res, idx) => {
                  const id = `resp-tr-${idx}`
                  return (
                    <CollapsibleCard
                      key={id}
                      id={id}
                      title={
                        <code>
                          {res.toolName || 'tool_result'}
                          {res.isError ? ' (error)' : ''}
                        </code>
                      }
                      subtitle={res.toolCallId ? `call: ${res.toolCallId}` : undefined}
                      badge={formatSizeBadge(res.totalChars, res.estTokens)}
                      copyValue={res.rawText}
                      copyLabel={`Tool result ${res.toolName || idx + 1}`}
                      open={isOpen(id, Boolean(queryLower))}
                      onToggle={toggleCard}
                      onCopy={handleCopy}
                    >
                      <pre className="og-ai-inspector__code selectable">
                        {renderHighlightedText(res.rawText, queryLower)}
                      </pre>
                    </CollapsibleCard>
                  )
                })}
              </section>
            )}

            {parsed.response.textBlocks.length === 0 &&
              parsed.response.thinkingBlocks.length === 0 &&
              parsed.response.toolCalls.length === 0 &&
              !detail.error &&
              !parsed.response.errorMessage && (
                <EmptyState title="No assistant response body recorded" />
              )}
          </div>
        )}

        {tab === 'raw' && (
          <div className="og-ai-inspector__section-stack" data-testid="ai-inspector-raw">
            <CollapsibleCard
              id="raw-provider"
              title="Exact provider request payload (before_provider_request)"
              badge={`${rawProviderJson.length.toLocaleString()} chars`}
              copyValue={rawProviderJson}
              copyLabel="Provider payload JSON"
              open={isOpen('raw-provider', Boolean(queryLower && countOccurrences(rawProviderJson, queryLower) > 0))}
              onToggle={toggleCard}
              onCopy={handleCopy}
              testId="ai-inspector-raw-provider"
            >
              <pre className="og-ai-inspector__code selectable">
                {renderHighlightedText(rawProviderJson, queryLower)}
              </pre>
            </CollapsibleCard>

            <CollapsibleCard
              id="raw-canonical"
              title="Canonical full request context (context_with_system)"
              badge={`${rawCanonicalJson.length.toLocaleString()} chars`}
              copyValue={rawCanonicalJson}
              copyLabel="Canonical context JSON"
              open={isOpen('raw-canonical', Boolean(queryLower && countOccurrences(rawCanonicalJson, queryLower) > 0))}
              onToggle={toggleCard}
              onCopy={handleCopy}
              testId="ai-inspector-raw-canonical"
            >
              <pre className="og-ai-inspector__code selectable">
                {renderHighlightedText(rawCanonicalJson, queryLower)}
              </pre>
            </CollapsibleCard>

            <CollapsibleCard
              id="raw-response"
              title="Assistant response"
              badge={`${rawResponseJson.length.toLocaleString()} chars`}
              copyValue={rawResponseJson}
              copyLabel="Response JSON"
              open={isOpen('raw-response', Boolean(queryLower && countOccurrences(rawResponseJson, queryLower) > 0))}
              onToggle={toggleCard}
              onCopy={handleCopy}
              testId="ai-inspector-raw-response"
            >
              <pre className="og-ai-inspector__code selectable">
                {renderHighlightedText(rawResponseJson, queryLower)}
              </pre>
            </CollapsibleCard>
          </div>
        )}
      </div>
    </div>
  )
}

/** Modal/drawer host that lazily fetches one exchange by id and handles Escape/backdrop dismissal. */
export function BotAiExchangeInspectorModal({
  exchangeId,
  loadExchange,
  onCopyText,
  onClose,
}: {
  exchangeId: string
  loadExchange: (exchangeId: string) => Promise<BotAiExchangeDetail | null>
  onCopyText?: (text: string, label: string) => void
  onClose: () => void
}) {
  const [detail, setDetail] = useState<BotAiExchangeDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setDetail(null)
    loadExchange(exchangeId)
      .then((result) => {
        if (cancelled) return
        if (!result) {
          setLoadError('This AI exchange is no longer stored (it may have been pruned or cleared).')
        } else {
          setDetail(result)
        }
        setLoading(false)
      })
      .catch((cause) => {
        if (cancelled) return
        setLoadError(cause instanceof Error ? cause.message : String(cause))
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [exchangeId, loadExchange])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  return (
    <div
      className="og-ai-inspector-backdrop"
      data-escape-layer
      data-testid="ai-exchange-inspector-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="og-ai-inspector-drawer" role="dialog" aria-modal="true" aria-label="AI Request Inspector">
        {loading && (
          <div className="og-ai-inspector__state">
            <EmptyState title="Loading AI exchange…" />
          </div>
        )}
        {!loading && loadError && (
          <div className="og-ai-inspector__state">
            <div className="og-ai-inspector__header">
              <h2 className="og-ai-inspector__title">AI Request Inspector</h2>
              <IconButton icon={X} size="sm" label="Close inspector" onClick={onClose} />
            </div>
            <EmptyState title="Exchange unavailable">{loadError}</EmptyState>
          </div>
        )}
        {!loading && detail && (
          <BotAiExchangeInspectorContent detail={detail} onCopyText={onCopyText} onClose={onClose} />
        )}
      </div>
    </div>
  )
}
