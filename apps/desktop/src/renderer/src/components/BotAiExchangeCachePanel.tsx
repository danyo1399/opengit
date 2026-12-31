/**
 * Cache observability panel for the AI Request Inspector.
 *
 * Displays:
 * - Normalized input-cache token breakdown, hit rate (or N/A), status, savings, and elapsed time
 * - Deterministic primary cache diagnosis, contributing factors, anomaly badge, and TTL caveats
 * - Hash match/mismatch summary (model/provider, session, system prompt, tools, conversation prefix)
 * - Direct navigation (`onNavigateExchange`) to `previousComparableExchangeId`
 * - Side-by-side diffs (system prompt, tool declarations, conversation prefix) when both payloads exist
 * - Graceful degraded / legacy states when full payloads or v36 fingerprints are absent.
 *
 * Strictly CSP-safe: zero inline styles.
 */
import { useMemo, useState } from 'react'
import { diffLines } from 'diff'
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  HelpCircle,
  Info,
  Layers,
  XCircle,
} from 'lucide-react'
import {
  parseExchangeForInspector,
  safeFormatJson,
  type BotAiExchangeDetail,
} from '@shared/botAiExchanges'
import {
  formatCacheDiagnosisFactorLabel,
  formatCacheDiagnosisLabel,
  formatCacheHitRate,
  formatCacheUsageStatusLabel,
  formatElapsedSincePrevious,
  formatTokenCount,
  formatUsdCost,
  type BotExchangeCacheDiagnosisDetail,
} from '@shared/botMetrics'
import { Button } from '@renderer/ui/Button'
import { cx } from '@renderer/util/cx'
import { fullDateTime } from '@renderer/util/format'

interface SideBySideRow {
  leftNum: number | null
  leftText: string
  leftKind: 'same' | 'removed' | 'empty'
  rightNum: number | null
  rightText: string
  rightKind: 'same' | 'added' | 'empty'
}

function splitDiffLines(value: string): string[] {
  if (!value) return []
  const lines = value.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function buildSideBySideRows(beforeText: string, afterText: string, maxRows = 400): {
  rows: SideBySideRow[]
  hasDiff: boolean
  truncated: boolean
} {
  if (beforeText === afterText) {
    return { rows: [], hasDiff: false, truncated: false }
  }
  const parts = diffLines(beforeText, afterText)
  const rows: SideBySideRow[] = []
  let leftLine = 1
  let rightLine = 1
  let i = 0

  while (i < parts.length) {
    const part = parts[i]
    if (!part.added && !part.removed) {
      const lines = splitDiffLines(part.value)
      // Show context edges around changes (first 2 and last 2 lines for long unchanged runs)
      if (lines.length > 8) {
        for (const l of lines.slice(0, 2)) {
          rows.push({ leftNum: leftLine++, leftText: l, leftKind: 'same', rightNum: rightLine++, rightText: l, rightKind: 'same' })
        }
        const skipped = lines.length - 4
        rows.push({
          leftNum: null,
          leftText: `… ${skipped} unchanged lines …`,
          leftKind: 'empty',
          rightNum: null,
          rightText: `… ${skipped} unchanged lines …`,
          rightKind: 'empty',
        })
        leftLine += skipped
        rightLine += skipped
        for (const l of lines.slice(-2)) {
          rows.push({ leftNum: leftLine++, leftText: l, leftKind: 'same', rightNum: rightLine++, rightText: l, rightKind: 'same' })
        }
      } else {
        for (const l of lines) {
          rows.push({ leftNum: leftLine++, leftText: l, leftKind: 'same', rightNum: rightLine++, rightText: l, rightKind: 'same' })
        }
      }
      i++
      continue
    }

    const removedLines: string[] = []
    const addedLines: string[] = []
    while (i < parts.length && (parts[i].removed || parts[i].added)) {
      if (parts[i].removed) removedLines.push(...splitDiffLines(parts[i].value))
      else addedLines.push(...splitDiffLines(parts[i].value))
      i++
    }
    const pairCount = Math.max(removedLines.length, addedLines.length)
    for (let k = 0; k < pairCount; k++) {
      const hasL = k < removedLines.length
      const hasR = k < addedLines.length
      rows.push({
        leftNum: hasL ? leftLine++ : null,
        leftText: hasL ? removedLines[k] : '',
        leftKind: hasL ? 'removed' : 'empty',
        rightNum: hasR ? rightLine++ : null,
        rightText: hasR ? addedLines[k] : '',
        rightKind: hasR ? 'added' : 'empty',
      })
    }
  }

  const truncated = rows.length > maxRows
  return {
    rows: truncated ? rows.slice(0, maxRows) : rows,
    hasDiff: true,
    truncated,
  }
}

function isRec(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function extractDiffableSections(detail: BotAiExchangeDetail): {
  systemText: string
  toolsText: string
  earlierPrefixText: string
  postResponsePrefixText: string
} {
  const parsed = parseExchangeForInspector(detail)
  const payload = isRec(detail.providerPayload) ? detail.providerPayload : null

  // System prompt text (prefer wire payload if structured with cache_control/instructions, else parsed sections)
  let systemText: string
  if (payload && payload.system !== undefined && payload.system !== null) {
    systemText = typeof payload.system === 'string' ? payload.system : safeFormatJson(payload.system, 2)
  } else if (payload && payload.systemInstruction !== undefined && payload.systemInstruction !== null) {
    systemText = safeFormatJson(payload.systemInstruction, 2)
  } else if (payload && typeof payload.instructions === 'string') {
    systemText = payload.instructions
  } else {
    systemText = parsed.systemSections.map((s) => `## ${s.title}\n${s.text}`).join('\n\n')
  }

  // Tool declarations text (preserve exact declaration order)
  let toolsText: string
  if (payload && Array.isArray(payload.tools)) {
    toolsText = safeFormatJson(payload.tools, 2)
  } else {
    toolsText = parsed.tools
      .map((t, idx) => `${idx + 1}. ${t.name}\n${t.description}\n${t.parametersJson}`)
      .join('\n\n')
  }

  // Conversation prefix text: earlier messages before trailing non-assistant trigger
  let lastAsstIdx = -1
  for (let i = parsed.messages.length - 1; i >= 0; i--) {
    if (parsed.messages[i].role === 'assistant') {
      lastAsstIdx = i
      break
    }
  }
  const earlierMsgs =
    lastAsstIdx >= 0
      ? lastAsstIdx === parsed.messages.length - 1
        ? parsed.messages.slice(0, lastAsstIdx)
        : parsed.messages.slice(0, lastAsstIdx + 1)
      : []

  const formatMsg = (role: string, rawText: string) => `[${role}]\n${rawText}`
  const earlierPrefixText = earlierMsgs.map((m) => formatMsg(m.role, m.rawText)).join('\n\n---\n\n')

  const respParts: string[] = []
  for (const t of parsed.response.textBlocks) respParts.push(t.text)
  for (const tc of parsed.response.toolCalls) respParts.push(`${tc.name}(${tc.argumentsJson})`)
  const postEntries = parsed.messages.map((m) => formatMsg(m.role, m.rawText))
  if (respParts.length > 0) {
    postEntries.push(formatMsg('assistant', respParts.join('\n')))
  }
  const postResponsePrefixText = postEntries.join('\n\n---\n\n')

  return { systemText, toolsText, earlierPrefixText, postResponsePrefixText }
}

function StatusIcon({ state }: { state: 'match' | 'changed' | 'unknown' }) {
  if (state === 'match') return <CheckCircle2 size={13} className="og-ai-cache__icon--match" aria-hidden />
  if (state === 'changed') return <XCircle size={13} className="og-ai-cache__icon--changed" aria-hidden />
  return <HelpCircle size={13} className="og-ai-cache__icon--unknown" aria-hidden />
}

function shortHash(hash: string | null | undefined): string {
  if (!hash) return '—'
  return hash.slice(0, 12)
}

function SideBySideDiffCard({
  id,
  title,
  hashStatus,
  beforeLabel,
  afterLabel,
  beforeText,
  afterText,
  defaultOpen,
  testId,
}: {
  id: string
  title: string
  hashStatus: 'match' | 'changed' | 'unknown'
  beforeLabel: string
  afterLabel: string
  beforeText: string
  afterText: string
  defaultOpen: boolean
  testId: string
}) {
  const [open, setOpen] = useState(defaultOpen)
  const diff = useMemo(() => buildSideBySideRows(beforeText, afterText), [beforeText, afterText])

  return (
    <div className="og-ai-inspector__card" data-testid={testId} data-has-diff={diff.hasDiff ? 'true' : 'false'}>
      <div className="og-ai-inspector__card-head">
        <button
          type="button"
          className="og-ai-inspector__card-toggle"
          aria-expanded={open}
          aria-controls={`cache-diff-body-${id}`}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          <span className="og-ai-inspector__card-title">{title}</span>
        </button>
        <span
          className={cx(
            'og-ai-cache__status-pill',
            hashStatus === 'changed' || diff.hasDiff
              ? 'og-ai-cache__status-pill--changed'
              : hashStatus === 'match'
                ? 'og-ai-cache__status-pill--match'
                : 'og-ai-cache__status-pill--unknown',
          )}
        >
          {diff.hasDiff ? 'Changed' : hashStatus === 'changed' ? 'Wire structure changed' : 'Unchanged'}
        </span>
      </div>
      {open && (
        <div id={`cache-diff-body-${id}`} className="og-ai-inspector__card-body">
          {!diff.hasDiff ? (
            <div className="og-ai-inspector__empty-note">
              {hashStatus === 'changed'
                ? 'Wire-level fingerprint differed (e.g., provider cache_control breakpoints or metadata), while extracted text matches.'
                : 'Identical to previous comparable exchange.'}
            </div>
          ) : (
            <div className="og-ai-cache__diff-wrap">
              <div className="og-ai-cache__diff-head">
                <span>{beforeLabel}</span>
                <span>{afterLabel}</span>
              </div>
              <div className="og-ai-cache__diff-grid mono selectable">
                {diff.rows.map((row, idx) => (
                  <div key={idx} className="og-ai-cache__diff-row">
                    <div className={cx('og-ai-cache__diff-cell', `og-ai-cache__diff-cell--${row.leftKind}`)}>
                      <span className="og-ai-cache__diff-ln">{row.leftNum ?? ''}</span>
                      <span className="og-ai-cache__diff-txt">{row.leftText}</span>
                    </div>
                    <div className={cx('og-ai-cache__diff-cell', `og-ai-cache__diff-cell--${row.rightKind}`)}>
                      <span className="og-ai-cache__diff-ln">{row.rightNum ?? ''}</span>
                      <span className="og-ai-cache__diff-txt">{row.rightText}</span>
                    </div>
                  </div>
                ))}
              </div>
              {diff.truncated && (
                <div className="og-ai-inspector__empty-note">
                  Diff truncated to 400 rows for readability.
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export interface BotAiExchangeCachePanelProps {
  /** Persisted cache diagnosis + baseline metadata from `getExchangeCacheDiagnosis`. */
  diagnosis: BotExchangeCacheDiagnosisDetail | null
  /** True while `getExchangeCacheDiagnosis` is still loading. */
  diagnosisLoading?: boolean
  /** Current retained exchange payload (null in degraded metrics-only mode). */
  currentDetail: BotAiExchangeDetail | null
  /** Previous comparable retained exchange payload (null if pruned/unrecorded/not applicable). */
  previousDetail: BotAiExchangeDetail | null
  /** True while `previousDetail` is being fetched for side-by-side diffs. */
  previousDetailLoading?: boolean
  /** Navigate directly to another exchange (e.g. `previousComparableExchangeId`) inside the inspector. */
  onNavigateExchange?: (exchangeId: string) => void
}

export function BotAiExchangeCachePanel({
  diagnosis,
  diagnosisLoading = false,
  currentDetail,
  previousDetail,
  previousDetailLoading = false,
  onNavigateExchange,
}: BotAiExchangeCachePanelProps) {
  const diffSections = useMemo(() => {
    if (!currentDetail || !previousDetail) return null
    return {
      current: extractDiffableSections(currentDetail),
      previous: extractDiffableSections(previousDetail),
    }
  }, [currentDetail, previousDetail])

  if (diagnosisLoading && !diagnosis) {
    return (
      <div className="og-ai-cache__empty" data-testid="ai-inspector-cache-loading">
        Loading input-cache diagnosis…
      </div>
    )
  }

  if (!diagnosis) {
    // Fallback when metrics recording was disabled for this exchange
    const parsedUsage = currentDetail ? parseExchangeForInspector(currentDetail).response.usage : null
    return (
      <div className="og-ai-inspector__section-stack" data-testid="ai-inspector-cache-panel">
        <div className="og-ai-cache__notice" data-testid="ai-inspector-cache-no-metrics">
          <Info size={14} aria-hidden />
          <span>
            No persisted cache metrics or fingerprint diagnosis were recorded for this exchange (metrics recording may have been disabled or pruned).
          </span>
        </div>
        {parsedUsage && (
          <div className="og-ai-inspector__usage-grid mono">
            {parsedUsage.input !== undefined && <span>Uncached input: {parsedUsage.input.toLocaleString()}</span>}
            {parsedUsage.cacheRead !== undefined && <span>Cache read: {parsedUsage.cacheRead.toLocaleString()}</span>}
            {parsedUsage.cacheWrite !== undefined && <span>Cache write: {parsedUsage.cacheWrite.toLocaleString()}</span>}
          </div>
        )}
      </div>
    )
  }

  const ex = diagnosis.exchange
  const prev = diagnosis.previousComparable
  const cmp = diagnosis.hashComparison

  const diagTone = diagnosis.isCacheAnomaly
    ? 'danger'
    : diagnosis.cacheDiagnosis === null
      ? 'success'
      : diagnosis.cacheDiagnosis === 'cache_metrics_unavailable' ||
          diagnosis.cacheDiagnosis === 'first_request' ||
          diagnosis.cacheDiagnosis === 'warmup_expected'
        ? 'neutral'
        : 'warn'

  return (
    <div className="og-ai-inspector__section-stack" data-testid="ai-inspector-cache-panel">
      {diagnosis.isLegacyMetricRow && (
        <div className="og-ai-cache__notice" data-testid="ai-inspector-cache-legacy-notice">
          <Info size={14} aria-hidden />
          <span>
            Recorded before input-cache fingerprinting was enabled. Showing available token counts with N/A for unrecorded hashes and diagnosis.
          </span>
        </div>
      )}

      {/* Primary Diagnosis Card */}
      <section
        className={cx('og-ai-cache__diag-banner', `og-ai-cache__diag-banner--${diagTone}`)}
        data-testid="ai-inspector-cache-diagnosis"
        data-diagnosis={diagnosis.cacheDiagnosis ?? 'healthy'}
        data-anomaly={diagnosis.isCacheAnomaly ? 'true' : 'false'}
      >
        <div className="og-ai-cache__diag-top">
          <div className="og-ai-cache__diag-title-row">
            {diagnosis.isCacheAnomaly ? (
              <AlertTriangle size={16} aria-hidden />
            ) : (
              <Layers size={16} aria-hidden />
            )}
            <strong data-testid="ai-inspector-cache-diagnosis-label">
              {diagnosis.isLegacyMetricRow && !diagnosis.cacheDiagnosis
                ? 'Legacy exchange (no diagnosis)'
                : formatCacheDiagnosisLabel(diagnosis.cacheDiagnosis)}
            </strong>
            {diagnosis.isCacheAnomaly && (
              <span className="og-ai-cache__anomaly-pill" data-testid="ai-inspector-cache-anomaly-pill">
                Cache anomaly
              </span>
            )}
            {ex.isNewSession && <span className="og-ai-inspector__trigger-tag">New session</span>}
            {ex.afterCompaction && <span className="og-ai-inspector__trigger-tag">After compaction</span>}
          </div>
          {diagnosis.previousComparableExchangeId && onNavigateExchange && (
            <Button
              size="sm"
              onClick={() => onNavigateExchange(diagnosis.previousComparableExchangeId!)}
              data-testid="ai-inspector-open-previous-comparable"
            >
              <ArrowLeft size={13} aria-hidden />
              Open previous comparable
            </Button>
          )}
        </div>

        {diagnosis.cacheDiagnosisFactors.length > 0 && (
          <div className="og-ai-cache__factors" data-testid="ai-inspector-cache-factors">
            <span className="og-ai-cache__factors-label">Factors:</span>
            {diagnosis.cacheDiagnosisFactors.map((f) => (
              <span key={f} className="og-ai-inspector__trigger-chip">
                {formatCacheDiagnosisFactorLabel(f)}
              </span>
            ))}
          </div>
        )}

        <div className="og-ai-cache__ttl-note">
          <Clock size={12} aria-hidden />
          <span>
            {diagnosis.elapsedSincePreviousMs !== null
              ? `Elapsed since previous comparable: ${formatElapsedSincePrevious(diagnosis.elapsedSincePreviousMs)} (TTL heuristic: ${formatElapsedSincePrevious(diagnosis.ttlHeuristicMs)}). `
              : 'No prior successful comparable exchange. '}
            {diagnosis.ttlCaveat}
          </span>
        </div>
      </section>

      {/* Token & Hit-Rate Breakdown */}
      <section className="og-ai-inspector__group" data-testid="ai-inspector-cache-breakdown">
        <div className="og-ai-inspector__group-head">
          <h3>Input-cache breakdown</h3>
        </div>
        <div className="og-ai-cache__metrics-grid">
          <div className="og-ai-cache__metric-box">
            <span className="og-ai-inspector__stat-label">Cache hit rate</span>
            <strong className="og-ai-cache__metric-val mono" data-testid="ai-inspector-cache-hit-rate">
              {formatCacheHitRate(ex.cacheHitRate)}
            </strong>
            {prev && (
              <span className="og-ai-cache__metric-sub mono">
                Prior: {formatCacheHitRate(prev.cacheHitRate)}
              </span>
            )}
          </div>
          <div className="og-ai-cache__metric-box">
            <span className="og-ai-inspector__stat-label">Cache status</span>
            <strong className="og-ai-cache__metric-val" data-testid="ai-inspector-cache-usage-status">
              {formatCacheUsageStatusLabel(ex.cacheUsageStatus)}
            </strong>
            <span className="og-ai-cache__metric-sub">Usage: {ex.usageSource}</span>
          </div>
          <div className="og-ai-cache__metric-box">
            <span className="og-ai-inspector__stat-label">Cache read</span>
            <strong className="og-ai-cache__metric-val mono">{formatTokenCount(ex.cacheReadTokens)}</strong>
            <span className="og-ai-cache__metric-sub mono">{ex.cacheReadTokens.toLocaleString()} tok</span>
          </div>
          <div className="og-ai-cache__metric-box">
            <span className="og-ai-inspector__stat-label">Cache write</span>
            <strong className="og-ai-cache__metric-val mono">{formatTokenCount(ex.cacheWriteTokens)}</strong>
            <span className="og-ai-cache__metric-sub mono">{ex.cacheWriteTokens.toLocaleString()} tok</span>
          </div>
          <div className="og-ai-cache__metric-box">
            <span className="og-ai-inspector__stat-label">Uncached input</span>
            <strong className="og-ai-cache__metric-val mono">{formatTokenCount(ex.inputTokens)}</strong>
            <span className="og-ai-cache__metric-sub mono">{ex.inputTokens.toLocaleString()} tok</span>
          </div>
          <div className="og-ai-cache__metric-box">
            <span className="og-ai-inspector__stat-label">Prompt input total</span>
            <strong className="og-ai-cache__metric-val mono">{formatTokenCount(ex.promptInputTokens)}</strong>
            <span className="og-ai-cache__metric-sub mono">{ex.promptInputTokens.toLocaleString()} tok</span>
          </div>
          <div className="og-ai-cache__metric-box">
            <span className="og-ai-inspector__stat-label">Cache savings</span>
            <strong className="og-ai-cache__metric-val mono" data-testid="ai-inspector-cache-savings">
              {ex.cacheSavingsUsd !== null ? formatUsdCost(ex.cacheSavingsUsd) : '—'}
            </strong>
            <span className="og-ai-cache__metric-sub">
              Cost: {ex.totalCostUsd !== null ? formatUsdCost(ex.totalCostUsd) : 'Unknown'}
            </span>
          </div>
        </div>
      </section>

      {/* Hash Comparison Table */}
      <section className="og-ai-inspector__group" data-testid="ai-inspector-cache-hashes">
        <div className="og-ai-inspector__group-head">
          <h3>Comparable baseline &amp; fingerprint comparison</h3>
          {prev && (
            <span className="og-ai-inspector__size mono">
              Baseline: {fullDateTime(prev.createdAt)} · {prev.hasRetainedExchange ? 'payload retained' : 'metrics only'}
            </span>
          )}
        </div>
        <div className="og-ai-cache__table-wrap">
          <table className="og-ai-cache__table">
            <thead>
              <tr>
                <th>Dimension</th>
                <th>Status</th>
                <th>Previous comparable</th>
                <th>Current</th>
              </tr>
            </thead>
            <tbody>
              <tr data-testid="cache-hash-row-model" data-status={cmp.modelOrProvider}>
                <td>Model / Provider / API</td>
                <td>
                  <span className={cx('og-ai-cache__status-pill', `og-ai-cache__status-pill--${cmp.modelOrProvider}`)}>
                    <StatusIcon state={cmp.modelOrProvider} /> {cmp.modelOrProvider}
                  </span>
                </td>
                <td className="mono">
                  {prev ? `${prev.provider ?? '—'}/${prev.model ?? '—'} (${prev.api ?? '—'})` : '—'}
                </td>
                <td className="mono">
                  {`${ex.provider ?? '—'}/${ex.model ?? '—'} (${ex.api ?? '—'})`}
                </td>
              </tr>
              <tr data-testid="cache-hash-row-session" data-status={cmp.session}>
                <td>Session</td>
                <td>
                  <span className={cx('og-ai-cache__status-pill', `og-ai-cache__status-pill--${cmp.session}`)}>
                    <StatusIcon state={cmp.session} /> {cmp.session}
                  </span>
                </td>
                <td className="mono">{prev?.sessionId ?? '—'}</td>
                <td className="mono">
                  {ex.sessionId ?? '—'}
                  {ex.isNewSession ? ' (reset)' : ''}
                </td>
              </tr>
              <tr data-testid="cache-hash-row-system" data-status={cmp.systemPrompt}>
                <td>System prompt hash</td>
                <td>
                  <span className={cx('og-ai-cache__status-pill', `og-ai-cache__status-pill--${cmp.systemPrompt}`)}>
                    <StatusIcon state={cmp.systemPrompt} /> {cmp.systemPrompt}
                  </span>
                </td>
                <td className="mono" title={prev?.systemPromptHash ?? undefined}>
                  {shortHash(prev?.systemPromptHash)}
                </td>
                <td className="mono" title={ex.systemPromptHash ?? undefined}>
                  {shortHash(ex.systemPromptHash)}
                </td>
              </tr>
              <tr data-testid="cache-hash-row-tools" data-status={cmp.tools}>
                <td>Tools hash (order &amp; schema)</td>
                <td>
                  <span className={cx('og-ai-cache__status-pill', `og-ai-cache__status-pill--${cmp.tools}`)}>
                    <StatusIcon state={cmp.tools} /> {cmp.tools}
                  </span>
                </td>
                <td className="mono" title={prev?.toolsHash ?? undefined}>
                  {shortHash(prev?.toolsHash)}
                </td>
                <td className="mono" title={ex.toolsHash ?? undefined}>
                  {shortHash(ex.toolsHash)}
                </td>
              </tr>
              <tr data-testid="cache-hash-row-prefix" data-status={cmp.conversationPrefix}>
                <td>Conversation prefix continuity</td>
                <td>
                  <span className={cx('og-ai-cache__status-pill', `og-ai-cache__status-pill--${cmp.conversationPrefix}`)}>
                    <StatusIcon state={cmp.conversationPrefix} /> {cmp.conversationPrefix}
                  </span>
                </td>
                <td className="mono" title={prev?.conversationPostResponseHash ?? undefined}>
                  post: {shortHash(prev?.conversationPostResponseHash)}
                </td>
                <td className="mono" title={ex.conversationPrefixHash ?? undefined}>
                  pre: {shortHash(ex.conversationPrefixHash)}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* Side-by-side diffs when both payloads are retained */}
      {diagnosis.previousComparableExchangeId && (
        <section className="og-ai-inspector__group" data-testid="ai-inspector-cache-diffs">
          <div className="og-ai-inspector__group-head">
            <h3>Side-by-side payload diffs vs previous comparable</h3>
          </div>
          {previousDetailLoading ? (
            <div className="og-ai-inspector__empty-note">Loading previous exchange payload for diffing…</div>
          ) : diffSections ? (
            <>
              <SideBySideDiffCard
                id="system"
                title="System prompt diff"
                hashStatus={cmp.systemPrompt}
                beforeLabel="Previous comparable"
                afterLabel="Current"
                beforeText={diffSections.previous.systemText}
                afterText={diffSections.current.systemText}
                defaultOpen={cmp.systemPrompt === 'changed'}
                testId="cache-diff-system"
              />
              <SideBySideDiffCard
                id="tools"
                title="Tool declarations diff"
                hashStatus={cmp.tools}
                beforeLabel="Previous comparable"
                afterLabel="Current"
                beforeText={diffSections.previous.toolsText}
                afterText={diffSections.current.toolsText}
                defaultOpen={cmp.tools === 'changed'}
                testId="cache-diff-tools"
              />
              <SideBySideDiffCard
                id="prefix"
                title="Conversation prefix diff (prior post-response vs current prefix)"
                hashStatus={cmp.conversationPrefix}
                beforeLabel="Previous post-response prefix"
                afterLabel="Current earlier prefix"
                beforeText={diffSections.previous.postResponsePrefixText}
                afterText={diffSections.current.earlierPrefixText}
                defaultOpen={cmp.conversationPrefix === 'changed'}
                testId="cache-diff-prefix"
              />
            </>
          ) : (
            <div className="og-ai-cache__notice" data-testid="ai-inspector-cache-diffs-unavailable">
              <Info size={14} aria-hidden />
              <span>
                Side-by-side text diffs require retained full payloads for both exchanges.{' '}
                {!currentDetail && !prev?.hasRetainedExchange
                  ? 'Neither exchange currently has a retained payload.'
                  : !currentDetail
                    ? 'This exchange is metrics-only (full payload was pruned or full capture was disabled).'
                    : 'The previous comparable exchange payload is no longer retained.'}
              </span>
            </div>
          )}
        </section>
      )}
    </div>
  )
}
