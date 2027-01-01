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
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDownRight,
  Bot,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  Download,
  HelpCircle,
  Image as ImageIcon,
  MessageSquare,
  Minimize2,
  Search,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react'
import {
  formatAiExchangeSourceLabel,
  formatElidedImageBytes,
  buildExchangeDownloadJson,
  exchangeDownloadFilename,
  parseExchangeForInspector,
  safeFormatJson,
  type BotAiExchangeAffinityDiagnostics,
  type BotAiExchangeDetail,
  type BotAiExchangeElidedImage,
  type BotAiExchangeTrigger,
  type BotAiExchangeTriggerWrapperKind,
  type InspectorMessage,
  type InspectorSystemGroup,
  type InspectorSystemSection,
  type InspectorToolDeclaration,
} from '@shared/botAiExchanges'
import {
  formatCacheHitRate,
  formatTokenCount,
  formatUsdCost,
  type BotExchangeCacheDiagnosisDetail,
} from '@shared/botMetrics'
import { BotAiExchangeCachePanel } from '@renderer/components/BotAiExchangeCachePanel'
import { Button, IconButton } from '@renderer/ui/Button'
import { EmptyState, SegmentedControl } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { fullDateTime } from '@renderer/util/format'

export type InspectorTab = 'request' | 'response' | 'cache' | 'raw'

export interface InspectorUiState {
  tab: InspectorTab
  search: string
  openMap: Record<string, boolean>
  defaultExpanded: boolean
  earlierContextExpanded: boolean
  helpOpen: boolean
  scrollTop: number
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

const GROUP_META: ReadonlyArray<{ group: InspectorSystemGroup; title: string; testId: string }> = [
  { group: 'system', title: 'System prompt sections', testId: 'ai-inspector-group-system' },
  { group: 'context_files', title: 'AGENTS.md & context files', testId: 'ai-inspector-group-context' },
  { group: 'persona_origin', title: 'Persona & origin additions', testId: 'ai-inspector-group-persona' },
  { group: 'rules_skills', title: 'Rules & skills guidance', testId: 'ai-inspector-group-rules' },
]

const WRAPPER_LABELS: Record<BotAiExchangeTriggerWrapperKind, string> = {
  turn_instructions: 'Turn instructions',
  origin: 'Origin wrapper',
  quote: 'Quoted message',
  attachments_manifest: 'Attachments manifest',
  inline_file: 'Inline file',
  git_context: 'Git context',
}

function TriggerKindIcon({ trigger }: { trigger: BotAiExchangeTrigger }) {
  switch (trigger.kind) {
    case 'user':
      return <MessageSquare size={14} aria-hidden />
    case 'tool_result':
      return <Wrench size={14} aria-hidden />
    case 'bot':
      return <Bot size={14} aria-hidden />
    case 'system':
      return trigger.originKind === 'routine' ? <Clock size={14} aria-hidden /> : <Cpu size={14} aria-hidden />
    case 'compaction':
      return <Minimize2 size={14} aria-hidden />
    case 'image_description':
      return <ImageIcon size={14} aria-hidden />
    default:
      return <Sparkles size={14} aria-hidden />
  }
}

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
  domId?: string
  title: ReactNode
  subtitle?: string
  badge?: string
  copyValue?: string
  copyLabel?: string
  open: boolean
  onToggle: (id: string) => void
  onCopy: (text: string, label: string) => void
  className?: string
  dataAttributes?: Record<string, string | number | undefined>
  testId?: string
  children: ReactNode
}

function CollapsibleCard({
  id,
  domId,
  title,
  subtitle,
  badge,
  copyValue,
  copyLabel,
  open,
  onToggle,
  onCopy,
  className,
  dataAttributes,
  testId,
  children,
}: CollapsibleCardProps) {
  return (
    <div id={domId} className={cx('og-ai-inspector__card', className)} data-testid={testId} {...dataAttributes}>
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

type BotAiHttpHeadersState = 'legacy' | 'unavailable' | 'captured'

function botAiHttpHeadersState(detail: BotAiExchangeDetail): BotAiHttpHeadersState {
  const diagnostics = detail.httpHeaders
  if (!diagnostics) return 'legacy'
  const unavailable =
    diagnostics.attempts.length === 0
      ? diagnostics.unavailable === true
      : diagnostics.attempts.every(
          (attempt) =>
            attempt.transport === 'unavailable' ||
            (attempt.requestHeaders === null && attempt.responseHeaders === null),
        )
  return unavailable ? 'unavailable' : 'captured'
}

function botAiHttpHeadersNote(state: BotAiHttpHeadersState): string {
  if (state === 'legacy') return 'Not captured (legacy exchange)'
  if (state === 'unavailable') return 'Unavailable for this transport'
  return ''
}

function formatAffinityStatusLabel(affinity: BotAiExchangeAffinityDiagnostics): string {
  switch (affinity.status) {
    case 'sent':
      return 'Sent'
    case 'fallback_succeeded':
      return 'Fallback retry succeeded'
    case 'fallback_failed':
      return 'Fallback retry failed'
    case 'suppressed':
      return 'Suppressed (learned)'
    case 'disabled':
      return 'Off'
    case 'omitted':
      return 'Omitted'
    case 'unsupported':
      return 'Not applicable'
  }
}

function formatAffinityReasonText(affinity: BotAiExchangeAffinityDiagnostics): string {
  switch (affinity.reason) {
    case 'configured_off':
      return 'Disabled in provider settings'
    case 'learned_suppression':
      return affinity.matchedToken && affinity.rejectedStatus
        ? `Skipped automatically after prior HTTP ${affinity.rejectedStatus} (${affinity.matchedToken})`
        : 'Skipped automatically via learned compatibility suppression'
    case 'rejected_400':
    case 'rejected_422':
      return affinity.matchedToken && affinity.rejectedStatus
        ? `Retried once without affinity after HTTP ${affinity.rejectedStatus} (${affinity.matchedToken})`
        : `Retried once without affinity after HTTP ${affinity.rejectedStatus ?? (affinity.reason === 'rejected_422' ? 422 : 400)}`
    case 'compaction':
      return 'Omitted for compaction request'
    case 'no_session':
      return 'Omitted (no active session)'
    case 'auto_inactive':
      return 'Auto (not sent for built-in default)'
    case 'unsupported_api':
      return 'Unsupported API protocol'
    default:
      return ''
  }
}

function formatAffinityOverviewSummary(affinity: BotAiExchangeAffinityDiagnostics): string {
  const label = formatAffinityStatusLabel(affinity)
  if (affinity.status === 'sent' && affinity.format) {
    return `${label} (${affinity.format})`
  }
  if ((affinity.status === 'fallback_succeeded' || affinity.status === 'fallback_failed' || affinity.status === 'suppressed') && affinity.matchedToken) {
    return `${label} · ${affinity.matchedToken}`
  }
  if (affinity.status === 'omitted' && affinity.reason === 'compaction') {
    return `${label} (compaction)`
  }
  if (affinity.status === 'omitted' && affinity.reason === 'no_session') {
    return `${label} (no session)`
  }
  return label
}

function botAiHttpHeadersSearchText(detail: BotAiExchangeDetail): string {
  const state = botAiHttpHeadersState(detail)
  const affinity = detail.httpHeaders?.affinity
  const affinityText = affinity
    ? `Prompt-cache affinity ${formatAffinityStatusLabel(affinity)} ${formatAffinityReasonText(affinity)}`
    : ''
  return `HTTP headers (redacted) ${botAiHttpHeadersNote(state)} ${affinityText} ${safeFormatJson(detail.httpHeaders ?? null, 2)}`
}

interface BotAiExchangeHttpHeadersProps {
  detail: BotAiExchangeDetail
  queryLower: string
  open: boolean
  onToggle: (id: string) => void
  onCopy: (text: string, label: string) => void
}

function BotAiExchangeHttpHeaders({
  detail,
  queryLower,
  open,
  onToggle,
  onCopy,
}: BotAiExchangeHttpHeadersProps) {
  const state = botAiHttpHeadersState(detail)
  const note = botAiHttpHeadersNote(state)
  const affinity = detail.httpHeaders?.affinity
  const affinityStatusLabel = affinity ? formatAffinityStatusLabel(affinity) : ''
  const affinityReasonText = affinity ? formatAffinityReasonText(affinity) : ''
  const copyValue = detail.httpHeaders ? safeFormatJson(detail.httpHeaders, 2) : note
  return (
    <CollapsibleCard
      id="http-headers"
      title={renderHighlightedText('HTTP headers (redacted)', queryLower)}
      copyValue={copyValue}
      copyLabel="HTTP headers"
      open={open}
      onToggle={onToggle}
      onCopy={onCopy}
      testId="ai-inspector-http-headers"
      dataAttributes={{ 'data-state': state }}
    >
      {affinity && (
        <div
          className="og-ai-inspector__group"
          data-testid="ai-inspector-affinity"
          data-affinity-status={affinity.status}
        >
          <span className="og-ai-inspector__stat-label">
            {renderHighlightedText('Prompt-cache affinity', queryLower)}
          </span>
          <div className="og-ai-inspector__trigger-chips">
            <span className="og-ai-inspector__trigger-chip">
              {renderHighlightedText(affinityStatusLabel, queryLower)}
            </span>
            <span className="og-ai-inspector__trigger-chip mono">
              {renderHighlightedText(`mode: ${affinity.mode}`, queryLower)}
            </span>
            {affinity.format && (
              <span className="og-ai-inspector__trigger-chip mono">
                {renderHighlightedText(`format: ${affinity.format}`, queryLower)}
              </span>
            )}
            {affinity.promptCacheKeySent && (
              <span className="og-ai-inspector__trigger-chip mono">
                {renderHighlightedText('body: prompt_cache_key', queryLower)}
              </span>
            )}
            {affinity.affinityHeadersSent && affinity.affinityHeadersSent.length > 0 && (
              <span className="og-ai-inspector__trigger-chip mono">
                {renderHighlightedText(`headers: ${affinity.affinityHeadersSent.join(', ')}`, queryLower)}
              </span>
            )}
            {affinity.retriedWithoutAffinity && (
              <span className="og-ai-inspector__trigger-chip">
                {renderHighlightedText('Retried once without affinity', queryLower)}
              </span>
            )}
            {affinity.learnedSuppression && (
              <span className="og-ai-inspector__trigger-chip">
                {renderHighlightedText('Learned suppression active', queryLower)}
              </span>
            )}
          </div>
          {affinityReasonText && (
            <span className="og-ai-inspector__trigger-subnote">
              {renderHighlightedText(affinityReasonText, queryLower)}
            </span>
          )}
        </div>
      )}
      {state !== 'captured' ? (
        <span>{renderHighlightedText(note, queryLower)}</span>
      ) : (
        detail.httpHeaders?.attempts.map((attempt) => {
          const requestText = attempt.requestHeaders === null ? 'Unavailable' : safeFormatJson(attempt.requestHeaders, 2)
          const responseText = attempt.responseHeaders === null ? 'Unavailable' : safeFormatJson(attempt.responseHeaders, 2)
          return (
            <div key={attempt.attempt} className="og-ai-inspector__group" data-testid={`ai-inspector-http-attempt-${attempt.attempt}`}>
              <span className="og-ai-inspector__stat-label">
                {renderHighlightedText(`Attempt #${attempt.attempt}`, queryLower)}
              </span>
              <div>
                <span className="og-ai-inspector__stat-label">{renderHighlightedText('Request', queryLower)}</span>
                <pre className="og-ai-inspector__code selectable">
                  {renderHighlightedText(requestText, queryLower)}
                </pre>
              </div>
              <div>
                <span className="og-ai-inspector__stat-label">{renderHighlightedText('Response', queryLower)}</span>
                <pre className="og-ai-inspector__code selectable">
                  {renderHighlightedText(responseText, queryLower)}
                </pre>
              </div>
            </div>
          )
        })
      )}
    </CollapsibleCard>
  )
}

export interface BotAiExchangeInspectorContentProps {
  detail: BotAiExchangeDetail
  cacheDiagnosis?: BotExchangeCacheDiagnosisDetail | null
  cacheDiagnosisLoading?: boolean
  previousComparableDetail?: BotAiExchangeDetail | null
  previousComparableLoading?: boolean
  onNavigateExchange?: (exchangeId: string) => void
  initialTab?: InspectorTab
  initialSearch?: string
  initialEarlierContextExpanded?: boolean
  initialHelpOpen?: boolean
  /** Optional externally persisted UI state (keeps tab, search, cards, and body scroll across remounts). */
  uiState?: InspectorUiState
  onUiStateChange?: (patch: Partial<InspectorUiState>) => void
  onCopyText?: (text: string, label: string) => void
  onDownloadJson?: (filename: string, content: string) => void
  onClose?: () => void
}

/** Pure inspectable body (also directly renderable in unit tests). */
export function BotAiExchangeInspectorContent({
  detail,
  cacheDiagnosis = null,
  cacheDiagnosisLoading = false,
  previousComparableDetail = null,
  previousComparableLoading = false,
  onNavigateExchange,
  initialTab = 'request',
  initialSearch = '',
  initialEarlierContextExpanded = false,
  initialHelpOpen = false,
  uiState,
  onUiStateChange,
  onCopyText,
  onDownloadJson,
  onClose,
}: BotAiExchangeInspectorContentProps) {
  const [localTab, setLocalTab] = useState<InspectorTab>(initialTab)
  const [localSearch, setLocalSearch] = useState(initialSearch)
  const [localOpenMap, setLocalOpenMap] = useState<Record<string, boolean>>({})
  const [localDefaultExpanded, setLocalDefaultExpanded] = useState(true)
  const [localEarlierContextExpanded, setLocalEarlierContextExpanded] = useState(initialEarlierContextExpanded)
  const [localHelpOpen, setLocalHelpOpen] = useState(initialHelpOpen)
  const [pendingScrollMsgIdx, setPendingScrollMsgIdx] = useState<number | null>(null)
  const [highlightedMsgIdx, setHighlightedMsgIdx] = useState<number | null>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const initialScrollTopRef = useRef(uiState?.scrollTop ?? 0)
  const restoredBodyScrollRef = useRef(false)
  const programmaticBodyScrollRef = useRef<number | null>(null)

  const tab = uiState?.tab ?? localTab
  const search = uiState?.search ?? localSearch
  const openMap = uiState?.openMap ?? localOpenMap
  const defaultExpanded = uiState?.defaultExpanded ?? localDefaultExpanded
  const earlierContextExpanded = uiState?.earlierContextExpanded ?? localEarlierContextExpanded
  const helpOpen = uiState?.helpOpen ?? localHelpOpen

  const setTab = (next: InspectorTab) => {
    if (next === tab) return
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0
      programmaticBodyScrollRef.current = 0
      requestAnimationFrame(() => {
        programmaticBodyScrollRef.current = null
      })
    }
    if (onUiStateChange) onUiStateChange({ tab: next, scrollTop: 0 })
    else setLocalTab(next)
  }

  const setSearch = (next: string) => {
    if (onUiStateChange) onUiStateChange({ search: next })
    else setLocalSearch(next)
  }

  const setEarlierContextExpanded = (next: boolean | ((value: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(earlierContextExpanded) : next
    if (onUiStateChange) onUiStateChange({ earlierContextExpanded: resolved })
    else setLocalEarlierContextExpanded(resolved)
  }

  const setHelpOpen = (next: boolean | ((value: boolean) => boolean)) => {
    const resolved = typeof next === 'function' ? next(helpOpen) : next
    if (onUiStateChange) onUiStateChange({ helpOpen: resolved })
    else setLocalHelpOpen(resolved)
  }

  useIsomorphicLayoutEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const target = initialScrollTopRef.current
    if (target > 0) {
      el.scrollTop = target
      programmaticBodyScrollRef.current = el.scrollTop
      const frame = requestAnimationFrame(() => {
        programmaticBodyScrollRef.current = null
      })
      restoredBodyScrollRef.current = true
      return () => cancelAnimationFrame(frame)
    }
    restoredBodyScrollRef.current = true
    return undefined
  }, [])

  const handleBodyScroll = () => {
    if (!restoredBodyScrollRef.current || !bodyRef.current || !onUiStateChange) return
    const currentTop = bodyRef.current.scrollTop
    if (
      programmaticBodyScrollRef.current !== null &&
      Math.abs(currentTop - programmaticBodyScrollRef.current) <= 1
    ) {
      programmaticBodyScrollRef.current = null
      return
    }
    programmaticBodyScrollRef.current = null
    onUiStateChange({ scrollTop: currentTop })
  }

  const parsed = useMemo(() => parseExchangeForInspector(detail), [detail])
  const trigger = parsed.trigger
  const rawProviderJson = useMemo(() => safeFormatJson(detail.providerPayload, 2), [detail.providerPayload])
  const rawCanonicalJson = useMemo(() => safeFormatJson(detail.canonicalContext, 2), [detail.canonicalContext])
  const rawResponseJson = useMemo(() => safeFormatJson(detail.response, 2), [detail.response])
  const downloadJson = useMemo(() => buildExchangeDownloadJson(detail), [detail])
  const httpHeadersSearchText = useMemo(() => botAiHttpHeadersSearchText(detail), [detail])

  const isChatSource = detail.source === 'chat'
  const splitMessages = isChatSource && trigger.earlierMessageCount > 0
  const earlierMessages = useMemo(
    () => (splitMessages ? parsed.messages.slice(0, trigger.newMessageStartIndex) : []),
    [splitMessages, parsed.messages, trigger.newMessageStartIndex],
  )
  const newMessages = useMemo(
    () => (splitMessages ? parsed.messages.slice(trigger.newMessageStartIndex) : parsed.messages),
    [splitMessages, parsed.messages, trigger.newMessageStartIndex],
  )
  const hasDrivingUserInEarlier = useMemo(
    () => earlierMessages.some((m) => m.role === 'user'),
    [earlierMessages],
  )

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (pendingScrollMsgIdx === null || tab !== 'request') return
    const targetIndex = pendingScrollMsgIdx
    const frame = requestAnimationFrame(() => {
      const el = document.getElementById(`ai-inspector-msg-${targetIndex}`)
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
      setPendingScrollMsgIdx(null)
    })
    return () => cancelAnimationFrame(frame)
  }, [pendingScrollMsgIdx, tab, earlierContextExpanded])

  const queryLower = search.trim().toLowerCase()
  const httpHeaderMatches = countOccurrences(httpHeadersSearchText, queryLower)

  const messageMatches = (msg: InspectorMessage): boolean =>
    !queryLower ||
    msg.role.toLowerCase().includes(queryLower) ||
    (msg.toolName?.toLowerCase().includes(queryLower) ?? false) ||
    (msg.toolCallId?.toLowerCase().includes(queryLower) ?? false) ||
    msg.rawText.toLowerCase().includes(queryLower)

  const searchSummary = useMemo(() => {
    if (!queryLower) return { total: 0, newMsgMatches: 0, earlierMsgMatches: 0 }
    if (tab === 'cache') {
      return { total: httpHeaderMatches, newMsgMatches: 0, earlierMsgMatches: 0 }
    }
    if (tab === 'raw') {
      return {
        total:
          httpHeaderMatches +
          countOccurrences(rawProviderJson, queryLower) +
          countOccurrences(rawCanonicalJson, queryLower) +
          countOccurrences(rawResponseJson, queryLower),
        newMsgMatches: 0,
        earlierMsgMatches: 0,
      }
    }
    if (tab === 'response') {
      let total = httpHeaderMatches
      for (const b of parsed.response.thinkingBlocks) total += countOccurrences(b.text, queryLower)
      for (const b of parsed.response.textBlocks) total += countOccurrences(b.text, queryLower)
      for (const tc of parsed.response.toolCalls) {
        total += countOccurrences(tc.name, queryLower) + countOccurrences(tc.argumentsJson, queryLower)
      }
      if (parsed.response.errorMessage) total += countOccurrences(parsed.response.errorMessage, queryLower)
      for (const tr of parsed.transcriptToolResults) total += countOccurrences(tr.rawText, queryLower)
      return { total, newMsgMatches: 0, earlierMsgMatches: 0 }
    }
    let total = httpHeaderMatches
    let newMsgMatches = 0
    let earlierMsgMatches = 0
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
      const msgHits =
        countOccurrences(msg.role, queryLower) +
        (msg.toolName ? countOccurrences(msg.toolName, queryLower) : 0) +
        countOccurrences(msg.rawText, queryLower)
      total += msgHits
      if (splitMessages && msg.index < trigger.newMessageStartIndex) {
        earlierMsgMatches += msgHits
      } else {
        newMsgMatches += msgHits
      }
    }
    return { total, newMsgMatches, earlierMsgMatches }
  }, [tab, queryLower, parsed, rawProviderJson, rawCanonicalJson, rawResponseJson, splitMessages, trigger.newMessageStartIndex, httpHeaderMatches])

  const searchMatches = searchSummary.total

  const isOpen = (id: string, matchedBySearch = false): boolean => {
    if (queryLower && matchedBySearch) return true
    if (id in openMap) return Boolean(openMap[id])
    return defaultExpanded
  }

  const toggleCard = (id: string) => {
    const nextOpenMap = { ...openMap, [id]: !isOpen(id) }
    if (onUiStateChange) onUiStateChange({ openMap: nextOpenMap })
    else setLocalOpenMap(nextOpenMap)
  }

  const expandAll = () => {
    if (onUiStateChange) {
      onUiStateChange({ defaultExpanded: true, earlierContextExpanded: true, openMap: {} })
    } else {
      setLocalDefaultExpanded(true)
      setLocalEarlierContextExpanded(true)
      setLocalOpenMap({})
    }
  }

  const collapseAll = () => {
    if (onUiStateChange) {
      onUiStateChange({ defaultExpanded: false, earlierContextExpanded: false, openMap: {} })
    } else {
      setLocalDefaultExpanded(false)
      setLocalEarlierContextExpanded(false)
      setLocalOpenMap({})
    }
  }

  const jumpToMessage = (msgIndex: number) => {
    const target = parsed.messages[msgIndex]
    if (!target) return
    const nextOpenMap = { ...openMap, [target.id]: true }
    if (onUiStateChange) {
      const patch: Partial<InspectorUiState> = { openMap: nextOpenMap }
      if (queryLower && !messageMatches(target)) patch.search = ''
      if (tab !== 'request') patch.tab = 'request'
      if (splitMessages && msgIndex < trigger.newMessageStartIndex) {
        patch.earlierContextExpanded = true
      }
      onUiStateChange(patch)
    } else {
      if (queryLower && !messageMatches(target)) setLocalSearch('')
      if (tab !== 'request') setLocalTab('request')
      if (splitMessages && msgIndex < trigger.newMessageStartIndex) {
        setLocalEarlierContextExpanded(true)
      }
      setLocalOpenMap(nextOpenMap)
    }
    setHighlightedMsgIdx(msgIndex)
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
    highlightTimerRef.current = setTimeout(() => setHighlightedMsgIdx(null), 1800)
    setPendingScrollMsgIdx(msgIndex)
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

  const filteredTools = parsed.tools.filter(toolMatches)
  const filteredEarlierMessages = earlierMessages.filter(messageMatches)
  const filteredNewMessages = newMessages.filter(messageMatches)
  const filteredMessages = splitMessages
    ? [...filteredEarlierMessages, ...filteredNewMessages]
    : filteredNewMessages
  const earlierAutoExpanded = Boolean(queryLower && filteredEarlierMessages.length > 0)
  const isEarlierOpen = earlierAutoExpanded || earlierContextExpanded

  const earlierTotalChars = earlierMessages.reduce((s, m) => s + m.totalChars, 0)
  const earlierTotalTokens = earlierMessages.reduce((s, m) => s + m.estTokens, 0)
  const newTotalChars = newMessages.reduce((s, m) => s + m.totalChars, 0)
  const newTotalTokens = newMessages.reduce((s, m) => s + m.estTokens, 0)

  const matchCountLabel = (() => {
    const base = `${searchMatches} ${searchMatches === 1 ? 'match' : 'matches'}`
    if (
      tab === 'request' &&
      splitMessages &&
      (searchSummary.newMsgMatches > 0 || searchSummary.earlierMsgMatches > 0)
    ) {
      return `${base} (${searchSummary.newMsgMatches} new · ${searchSummary.earlierMsgMatches} earlier)`
    }
    return base
  })()

  const renderMessageCard = (msg: InspectorMessage, scope: 'new' | 'earlier' | 'helper') => {
    const roleLabel =
      msg.role === 'toolResult' || msg.role === 'tool'
        ? `${msg.role}${msg.toolName ? `: ${msg.toolName}` : ''}${msg.isError ? ' (error)' : ''}`
        : msg.role
    const hasPromptAdditions =
      msg.promptAdditions &&
      msg.promptAdditions.length > 0 &&
      msg.promptAdditions.some((a) => a.kind !== 'user_text')
    const subtitleParts: string[] = []
    if (msg.toolCallId) subtitleParts.push(`call: ${msg.toolCallId}`)
    if (msg.role === 'compactionSummary') {
      subtitleParts.push(
        msg.tokensBefore !== undefined
          ? `replaces older history (~${msg.tokensBefore.toLocaleString()} tok before compaction)`
          : 'replaces older history',
      )
    }
    const isHighlighted = highlightedMsgIdx === msg.index
    return (
      <CollapsibleCard
        key={msg.id}
        id={msg.id}
        domId={`ai-inspector-msg-${msg.index}`}
        testId={`ai-inspector-message-${msg.index}`}
        className={cx(
          scope === 'new' && 'og-ai-inspector__card--new',
          scope === 'earlier' && 'og-ai-inspector__card--earlier',
          isHighlighted && 'og-ai-inspector__card--highlight',
        )}
        dataAttributes={{
          'data-message-index': msg.index,
          'data-message-scope': scope,
        }}
        title={
          <span className="og-ai-inspector__role-heading">
            <span className={cx('og-ai-inspector__role-badge', `og-ai-inspector__role-badge--${msg.role}`)}>
              {roleLabel}
            </span>
            <span className="og-faint mono">#{msg.index + 1}</span>
            {scope === 'new' && (
              <span className="og-ai-inspector__scope-pill og-ai-inspector__scope-pill--new" data-testid="ai-inspector-new-badge">
                New in this request
              </span>
            )}
            {scope === 'earlier' && (
              <span className="og-ai-inspector__scope-pill og-ai-inspector__scope-pill--earlier" data-testid="ai-inspector-earlier-badge">
                Earlier context
              </span>
            )}
          </span>
        }
        subtitle={subtitleParts.length > 0 ? subtitleParts.join(' · ') : undefined}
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
        ) : msg.blocks.length === 0 ? (
          <div className="og-ai-inspector__empty-note">
            {msg.role === 'compactionSummary'
              ? 'Compaction summary entry recorded with no text body in this snapshot.'
              : 'No text or structured content blocks in this message.'}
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
  }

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
          <span className="og-ai-inspector__stat-label">Context messages / Tools</span>
          <span className="og-ai-inspector__stat-value mono">
            {detail.messageCount} msgs{splitMessages ? ` (${trigger.newMessageCount} new)` : ''} · {detail.toolCount} tools
          </span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label" title="Estimated as chars ÷ 4; check Response → Usage for provider token counts">
            Request size (est.)
          </span>
          <span className="og-ai-inspector__stat-value mono" data-testid="ai-inspector-request-size">
            {formatSizeBadge(detail.requestChars, detail.requestEstTokens)}
          </span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label" title="Estimated as chars ÷ 4; check Response → Usage for provider token counts">
            Response size (est.)
          </span>
          <span className="og-ai-inspector__stat-value mono" data-testid="ai-inspector-response-size">
            {formatSizeBadge(detail.responseChars, detail.responseEstTokens)}
          </span>
        </div>
        {detail.httpHeaders?.affinity && (
          <div className="og-ai-inspector__stat" data-testid="ai-inspector-affinity-stat">
            <span className="og-ai-inspector__stat-label">Prompt-cache affinity</span>
            <span
              className="og-ai-inspector__stat-value mono"
              data-testid="ai-inspector-affinity-status"
              data-affinity-status={detail.httpHeaders.affinity.status}
            >
              {formatAffinityOverviewSummary(detail.httpHeaders.affinity)}
            </span>
          </div>
        )}
      </div>

      <div
        className={cx('og-ai-inspector__trigger', `og-ai-inspector__trigger--${trigger.kind}`)}
        data-testid="ai-inspector-triggered-by"
        data-trigger-kind={trigger.kind}
      >
        <div className="og-ai-inspector__trigger-icon">
          <TriggerKindIcon trigger={trigger} />
        </div>
        <div className="og-ai-inspector__trigger-body">
          <div className="og-ai-inspector__trigger-head">
            <span className="og-ai-inspector__trigger-kicker">Triggered by</span>
            <span className="og-ai-inspector__trigger-label" data-testid="ai-inspector-trigger-label">
              {trigger.label}
            </span>
            {trigger.originLabel && (
              <span className="og-ai-inspector__trigger-tag" data-testid="ai-inspector-trigger-origin">
                {trigger.originLabel}
              </span>
            )}
            {trigger.steered && (
              <span className="og-ai-inspector__trigger-tag og-ai-inspector__trigger-tag--accent">Steered</span>
            )}
            {trigger.afterCompaction && (
              <span className="og-ai-inspector__trigger-tag">After compaction</span>
            )}
            {trigger.isNewSession && (
              <span className="og-ai-inspector__trigger-tag">New session</span>
            )}
          </div>

          {trigger.kind === 'tool_result' && trigger.toolResults && trigger.toolResults.length > 0 ? (
            <div className="og-ai-inspector__trigger-details">
              <div className="og-ai-inspector__trigger-chips" data-testid="ai-inspector-trigger-tools">
                {trigger.toolResults.map((tr) => (
                  <span
                    key={`${tr.messageIndex}-${tr.toolCallId ?? tr.toolName}`}
                    className={cx('og-ai-inspector__trigger-chip mono', tr.isError && 'og-ai-inspector__trigger-chip--error')}
                  >
                    #{tr.messageIndex + 1} {tr.toolName}
                    {tr.toolCallId ? ` (${tr.toolCallId})` : ''}
                    {tr.isError ? ' [error]' : ''}
                  </span>
                ))}
              </div>
              {hasDrivingUserInEarlier && (
                <span className="og-ai-inspector__trigger-subnote">
                  Driving user prompt is in earlier context below.
                </span>
              )}
            </div>
          ) : trigger.noMessageNote ? (
            <div className="og-ai-inspector__trigger-details">
              <div className="og-ai-inspector__trigger-preview" title={trigger.preview}>
                {trigger.preview}
              </div>
              <div className="og-ai-inspector__trigger-subnote" data-testid="ai-inspector-trigger-note">
                {trigger.noMessageNote}
              </div>
            </div>
          ) : (
            <div className="og-ai-inspector__trigger-details">
              <div className="og-ai-inspector__trigger-preview" title={trigger.userTextPreview || trigger.preview}>
                {trigger.userTextPreview || trigger.preview}
              </div>
              {(trigger.wrappers && trigger.wrappers.length > 0) || (trigger.toolResults && trigger.toolResults.length > 0) ? (
                <div className="og-ai-inspector__trigger-chips">
                  {trigger.wrappers?.map((w) => (
                    <span key={w} className="og-ai-inspector__trigger-chip">
                      {WRAPPER_LABELS[w]}
                    </span>
                  ))}
                  {trigger.toolResults?.map((tr) => (
                    <span
                      key={`${tr.messageIndex}-${tr.toolCallId ?? tr.toolName}`}
                      className={cx('og-ai-inspector__trigger-chip mono', tr.isError && 'og-ai-inspector__trigger-chip--error')}
                    >
                      tool: {tr.toolName}
                      {tr.toolCallId ? ` (${tr.toolCallId})` : ''}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          )}
        </div>
        <div className="og-ai-inspector__trigger-actions">
          {trigger.triggerMessageIndices.length > 0 ? (
            <>
              <Button
                size="sm"
                onClick={() => jumpToMessage(trigger.triggerMessageIndices[0])}
                data-testid="ai-inspector-jump-trigger"
              >
                <ArrowDownRight size={13} aria-hidden />
                Jump to message #{trigger.triggerMessageIndices[0] + 1}
              </Button>
              {trigger.triggerMessageIndices.slice(1, 3).map((idx) => (
                <Button
                  key={idx}
                  size="sm"
                  onClick={() => jumpToMessage(idx)}
                  data-testid={`ai-inspector-jump-trigger-${idx + 1}`}
                >
                  #{idx + 1}
                </Button>
              ))}
              {trigger.triggerMessageIndices.length > 3 && (
                <span className="og-faint mono">+{trigger.triggerMessageIndices.length - 3}</span>
              )}
            </>
          ) : (
            <span className="og-ai-inspector__trigger-none" data-testid="ai-inspector-no-trigger-message">
              No chat user prompt
            </span>
          )}
        </div>
      </div>

      <div className="og-ai-inspector__help-bar">
        <span className="og-ai-inspector__help-summary">
          One entry = one LLM API call · Request shows full replayed context · ~tok estimates use chars ÷ 4 (see Response → Usage for provider counts)
        </span>
        <button
          type="button"
          className="og-ai-inspector__help-toggle"
          aria-expanded={helpOpen}
          onClick={() => setHelpOpen((v) => !v)}
          data-testid="ai-inspector-help-toggle"
        >
          <HelpCircle size={13} aria-hidden />
          {helpOpen ? 'Hide guide' : 'How to read this'}
        </button>
      </div>

      {helpOpen && (
        <div className="og-ai-inspector__help-legend" data-testid="ai-inspector-help-legend">
          <ul>
            <li>
              <strong>One entry = one provider API request:</strong> a single user turn or agent run with tool calls creates multiple entries—one for each model call in the tool loop.
            </li>
            <li>
              <strong>Full context replayed:</strong> <em>Request → Full context messages</em> lists every message sent to the provider. Earlier <code>user</code> prompts stay in context until compaction; newly added input for this call is marked <strong>New in this request</strong>.
            </li>
            <li>
              <strong>Compaction &amp; helper calls:</strong> a <code>compactionSummary</code> message replaces older history in chat requests. <code>Compaction</code> and <code>Image description</code> source entries are standalone helper calls with no chat user prompt.
            </li>
            <li>
              <strong>System &amp; bot wakes:</strong> routines, background jobs, sub-bot settle notices, and bot-to-bot messages appear as <code>user</code> rows with an Origin wrapper (or Routine header).
            </li>
            <li>
              <strong>Estimated vs actual tokens:</strong> <code>~tok</code> badges estimate tokens as <code>chars ÷ 4</code>. Check <strong>Response → Usage</strong> for actual provider-reported token usage.
            </li>
          </ul>
        </div>
      )}

      <div className="og-ai-inspector__toolbar">
        <SegmentedControl
          label="Inspector view"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'request', label: 'Request' },
            { value: 'response', label: 'Response' },
            { value: 'cache', label: cacheDiagnosis?.isCacheAnomaly ? 'Cache (!)' : 'Cache' },
            { value: 'raw', label: 'Raw JSON' },
          ]}
        />
        <div className="og-ai-inspector__search-wrap">
          <Search className="og-ai-inspector__search-icon" size={14} aria-hidden />
          <input
            className="og-input og-ai-inspector__search"
            placeholder="Search full exchange…"
            aria-label="Search inside exchange"
            data-testid="ai-inspector-search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {queryLower && (
            <span className="og-ai-inspector__match-count mono" data-testid="ai-inspector-match-count">
              {matchCountLabel}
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

      <div className="og-ai-inspector__body" ref={bodyRef} onScroll={handleBodyScroll} data-testid="ai-inspector-body">
        <BotAiExchangeHttpHeaders
          detail={detail}
          queryLower={queryLower}
          open={isOpen('http-headers', httpHeaderMatches > 0)}
          onToggle={toggleCard}
          onCopy={handleCopy}
        />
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
                <h3>
                  {detail.source === 'compaction'
                    ? `Compaction prompt messages (${filteredMessages.length})`
                    : detail.source === 'image_description'
                      ? `Helper prompt messages (${filteredMessages.length})`
                      : queryLower
                        ? `Full context messages (${filteredMessages.length} matching of ${parsed.messages.length})`
                        : splitMessages
                          ? `Full context messages (${parsed.messages.length} total · ${newMessages.length} new, ${earlierMessages.length} earlier)`
                          : `Full context messages (${parsed.messages.length})`}
                </h3>
                <span className="og-ai-inspector__size mono">
                  {formatSizeBadge(
                    filteredMessages.reduce((s, m) => s + m.totalChars, 0),
                    filteredMessages.reduce((s, m) => s + m.estTokens, 0),
                  )}
                </span>
              </div>
              {filteredMessages.length === 0 ? (
                <EmptyState
                  title={
                    queryLower
                      ? 'No context messages match the search'
                      : 'No context messages captured for this request'
                  }
                />
              ) : splitMessages ? (
                <>
                  {(!queryLower || filteredEarlierMessages.length > 0) && (
                    <div className="og-ai-inspector__earlier-group" data-testid="ai-inspector-earlier-context">
                      <button
                        type="button"
                        className="og-ai-inspector__earlier-toggle"
                        aria-expanded={isEarlierOpen}
                        onClick={() => setEarlierContextExpanded((v) => !v)}
                        data-testid="ai-inspector-earlier-context-toggle"
                      >
                        {isEarlierOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                        <span className="og-ai-inspector__earlier-title">
                          Earlier context ({earlierMessages.length} {earlierMessages.length === 1 ? 'message' : 'messages'})
                        </span>
                        {earlierMessages[0]?.role === 'compactionSummary' && (
                          <span className="og-ai-inspector__trigger-tag">starts with compactionSummary</span>
                        )}
                        {queryLower && filteredEarlierMessages.length > 0 && (
                          <span className="og-ai-inspector__trigger-tag og-ai-inspector__trigger-tag--accent">
                            {filteredEarlierMessages.length} matching
                          </span>
                        )}
                        <span className="og-ai-inspector__size mono">
                          {formatSizeBadge(earlierTotalChars, earlierTotalTokens)}
                        </span>
                      </button>
                      {isEarlierOpen && (
                        <div className="og-ai-inspector__earlier-list" data-testid="ai-inspector-earlier-list">
                          {filteredEarlierMessages.map((msg) => renderMessageCard(msg, 'earlier'))}
                        </div>
                      )}
                    </div>
                  )}

                  {filteredNewMessages.length > 0 && (
                    <div className="og-ai-inspector__new-group" data-testid="ai-inspector-new-messages">
                      <div className="og-ai-inspector__sub-group-head">
                        <span>
                          New in this request ({filteredNewMessages.length})
                        </span>
                        <span className="og-ai-inspector__size mono">
                          {formatSizeBadge(newTotalChars, newTotalTokens)}
                        </span>
                      </div>
                      {filteredNewMessages.map((msg) => renderMessageCard(msg, 'new'))}
                    </div>
                  )}
                </>
              ) : (
                <div className="og-ai-inspector__new-group" data-testid="ai-inspector-new-messages">
                  {filteredMessages.map((msg) => renderMessageCard(msg, isChatSource ? 'new' : 'helper'))}
                </div>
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

        {tab === 'cache' && (
          <BotAiExchangeCachePanel
            diagnosis={cacheDiagnosis}
            diagnosisLoading={cacheDiagnosisLoading}
            currentDetail={detail}
            previousDetail={previousComparableDetail}
            previousDetailLoading={previousComparableLoading}
            onNavigateExchange={onNavigateExchange}
          />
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

/** Degraded metrics-only view when full request/response payloads were pruned or unrecorded. */
export function BotAiExchangeMetricsOnlyContent({
  diagnosis,
  onNavigateExchange,
  onClose,
}: {
  diagnosis: BotExchangeCacheDiagnosisDetail
  onNavigateExchange?: (exchangeId: string) => void
  onClose?: () => void
}) {
  const ex = diagnosis.exchange
  const modelSummary =
    ex.provider && ex.model ? `${ex.provider}/${ex.model}` : ex.model || ex.provider || '—'
  return (
    <div className="og-ai-inspector" data-testid="ai-exchange-inspector-degraded">
      <div className="og-ai-inspector__header">
        <div className="og-ai-inspector__title-row">
          <h2 className="og-ai-inspector__title">AI Request Inspector</h2>
          <span className="og-ai-inspector__pill" data-testid="ai-inspector-source">
            {formatAiExchangeSourceLabel(ex.source)}
          </span>
          <span
            className={cx(
              'og-ai-inspector__pill',
              ex.status === 'ok' && 'og-ai-inspector__pill--ok',
              ex.status === 'error' && 'og-ai-inspector__pill--error',
              ex.status === 'aborted' && 'og-ai-inspector__pill--warn',
            )}
            data-testid="ai-inspector-status"
          >
            {ex.status}
          </span>
          <span className="og-ai-inspector__pill og-ai-inspector__pill--warn" data-testid="ai-inspector-metrics-only-pill">
            Metrics only
          </span>
        </div>
        <div className="og-ai-inspector__actions">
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

      <div className="og-ai-cache__degraded-banner" data-testid="ai-inspector-degraded-banner">
        Full request and response payloads are not stored for this exchange (they may have been pruned or full capture was disabled). Showing persisted usage &amp; cache diagnosis metrics.
      </div>

      <div className="og-ai-inspector__overview" data-testid="ai-inspector-overview">
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Bot</span>
          <span className="og-ai-inspector__stat-value">{ex.botName || ex.botId}</span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Time</span>
          <span className="og-ai-inspector__stat-value mono">{fullDateTime(ex.createdAt)}</span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Model</span>
          <span className="og-ai-inspector__stat-value mono">{modelSummary}</span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">API / Reasoning</span>
          <span className="og-ai-inspector__stat-value mono">
            {ex.api || '—'} · {ex.reasoningLevel || 'off'}
          </span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Duration</span>
          <span className="og-ai-inspector__stat-value mono">{Math.max(0, Math.round(ex.durationMs))} ms</span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Messages / Tools</span>
          <span className="og-ai-inspector__stat-value mono">
            {ex.messageCount} msgs · {ex.toolCount} tools
          </span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Tokens / Cache hit</span>
          <span className="og-ai-inspector__stat-value mono">
            {formatTokenCount(ex.totalTokens)} tok · {formatCacheHitRate(ex.cacheHitRate)}
          </span>
        </div>
        <div className="og-ai-inspector__stat">
          <span className="og-ai-inspector__stat-label">Cost</span>
          <span className="og-ai-inspector__stat-value mono">
            {ex.totalCostUsd !== null ? formatUsdCost(ex.totalCostUsd) : 'Unknown'}
          </span>
        </div>
      </div>

      <div className="og-ai-inspector__body">
        <BotAiExchangeCachePanel
          diagnosis={diagnosis}
          currentDetail={null}
          previousDetail={null}
          onNavigateExchange={onNavigateExchange}
        />
      </div>
    </div>
  )
}

/** Modal/drawer host that lazily fetches one exchange by id and handles Escape/backdrop dismissal. */
export function BotAiExchangeInspectorModal({
  exchangeId,
  loadExchange,
  loadCacheDiagnosis,
  uiState,
  onUiStateChange,
  onNavigateExchange,
  onMissing,
  onCopyText,
  onClose,
}: {
  exchangeId: string
  loadExchange: (exchangeId: string) => Promise<BotAiExchangeDetail | null>
  loadCacheDiagnosis?: (exchangeId: string) => Promise<BotExchangeCacheDiagnosisDetail | null>
  uiState?: InspectorUiState
  onUiStateChange?: (patch: Partial<InspectorUiState>) => void
  onNavigateExchange?: (exchangeId: string) => void
  /** Optional handler invoked when the exchange no longer exists (e.g. close gracefully when restoring). */
  onMissing?: () => void
  onCopyText?: (text: string, label: string) => void
  onClose: () => void
}) {
  const [detail, setDetail] = useState<BotAiExchangeDetail | null>(null)
  const [cacheDiagnosis, setCacheDiagnosis] = useState<BotExchangeCacheDiagnosisDetail | null>(null)
  const [previousDetail, setPreviousDetail] = useState<BotAiExchangeDetail | null>(null)
  const [previousDetailLoading, setPreviousDetailLoading] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const loadExchangeRef = useRef(loadExchange)
  loadExchangeRef.current = loadExchange
  const loadCacheDiagnosisRef = useRef(loadCacheDiagnosis)
  loadCacheDiagnosisRef.current = loadCacheDiagnosis
  const onMissingRef = useRef(onMissing)
  onMissingRef.current = onMissing
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    setDetail(null)
    setCacheDiagnosis(null)
    setPreviousDetail(null)
    setPreviousDetailLoading(false)

    const diagPromise = loadCacheDiagnosisRef.current
      ? loadCacheDiagnosisRef.current(exchangeId).catch(() => null)
      : Promise.resolve(null)

    Promise.all([loadExchangeRef.current(exchangeId), diagPromise])
      .then(([exResult, diagResult]) => {
        if (cancelled) return
        if (!exResult && !diagResult) {
          if (onMissingRef.current) {
            onMissingRef.current()
            return
          }
          setLoadError('This AI exchange is no longer stored (it may have been pruned or cleared).')
        } else {
          setDetail(exResult)
          setCacheDiagnosis(diagResult)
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
  }, [exchangeId])

  // Lazily load previous comparable exchange payload for side-by-side diffs when both payloads are retained.
  const prevComparableId =
    detail && cacheDiagnosis?.previousComparable?.hasRetainedExchange
      ? cacheDiagnosis.previousComparableExchangeId
      : null
  useEffect(() => {
    if (!prevComparableId) {
      setPreviousDetail(null)
      setPreviousDetailLoading(false)
      return
    }
    let cancelled = false
    setPreviousDetailLoading(true)
    loadExchangeRef
      .current(prevComparableId)
      .then((res) => {
        if (cancelled) return
        setPreviousDetail(res)
        setPreviousDetailLoading(false)
      })
      .catch(() => {
        if (cancelled) return
        setPreviousDetail(null)
        setPreviousDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [prevComparableId])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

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
          <BotAiExchangeInspectorContent
            key={detail.id}
            detail={detail}
            cacheDiagnosis={cacheDiagnosis}
            previousComparableDetail={previousDetail}
            previousComparableLoading={previousDetailLoading}
            onNavigateExchange={onNavigateExchange}
            uiState={uiState}
            onUiStateChange={onUiStateChange}
            onCopyText={onCopyText}
            onClose={onClose}
          />
        )}
        {!loading && !detail && cacheDiagnosis && (
          <BotAiExchangeMetricsOnlyContent
            key={cacheDiagnosis.exchange.exchangeId}
            diagnosis={cacheDiagnosis}
            onNavigateExchange={onNavigateExchange}
            onClose={onClose}
          />
        )}
      </div>
    </div>
  )
}
