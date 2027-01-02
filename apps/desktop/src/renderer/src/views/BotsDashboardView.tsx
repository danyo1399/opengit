/**
 * Bots Dashboard: profile-scoped AI usage, cost, efficiency, delegation
 * correlation, period comparison, and causation tree explorer.
 *
 * Strictly CSP-safe: renders SVG charts and tree indentation via attributes
 * and CSS classes only (zero inline `style` attributes or unsafe HTML).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  BarChart3,
  BookOpen,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  Layers,
  RefreshCw,
  RotateCcw,
  Settings,
  Terminal,
  Wrench,
} from 'lucide-react'
import {
  BOT_METRICS_DATE_PRESETS,
  BOT_METRICS_GROUP_BY_OPTIONS,
  BOT_METRICS_TIME_BUCKETS,
  computeDatePresetRange,
  formatCacheDiagnosisLabel,
  formatCacheHitRate,
  formatCauseKindLabel,
  formatElapsedSincePrevious,
  formatMetricLatency,
  formatMetricPercent,
  formatTokenCount,
  formatTriggerKindLabel,
  formatUsdCost,
  type BotDashboardTab,
  type BotMetricsDashboardData,
  type BotMetricsDatePreset,
  type BotMetricsDelta,
  type BotMetricsQuery,
  type BotMetricsSeriesGroupBy,
  type BotMetricsTimeBucket,
  type BotMetricsTimeSeriesBucket,
  type BotMetricsTraceDetail,
  type BotMetricsTraceListResult,
  type BotMetricsTurnNode,
  type BotRootTriggerKind,
  type BotSkillSeriesGroupBy,
  type BotSkillsMetricsDashboardData,
  type BotToolSeriesGroupBy,
  type BotToolsMetricsDashboardData,
  type BotTurnCauseKind,
} from '@shared/botMetrics'
import type { BotAiExchangeSource } from '@shared/botAiExchanges'
import { api, errorMessage, useAppEvent } from '@renderer/api/client'
import { BotsDashboardSkillsTab } from '@renderer/components/bots/BotsDashboardSkillsTab'
import { BotsDashboardToolsTab } from '@renderer/components/bots/BotsDashboardToolsTab'
import { useApp } from '@renderer/state/appStore'
import { useActivity } from '@renderer/state/activityStore'
import { Button } from '@renderer/ui/Button'
import { Banner, EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { fullDateTime, relativeTime } from '@renderer/util/format'
import '../styles/bots-dashboard.css'

const PRESET_LABELS: Readonly<Record<BotMetricsDatePreset, string>> = {
  today: 'Today',
  '24h': '24h',
  '7d': '7d',
  '30d': '30d',
  '90d': '90d',
  custom: 'Custom',
}

const BUCKET_LABELS: Readonly<Record<BotMetricsTimeBucket, string>> = {
  auto: 'Auto',
  hour: 'Hour',
  day: 'Day',
  week: 'Week',
  month: 'Month',
}

const GROUP_BY_LABELS: Readonly<Record<BotMetricsSeriesGroupBy, string>> = {
  bot: 'Bot',
  model: 'Model',
  cause: 'Cause',
  trigger: 'Trigger',
}

function toDateInputValue(epochMs: number): string {
  const d = new Date(epochMs)
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

function parseLocalDateStart(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const [y, m, d] = value.split('-').map(Number)
  const dt = new Date(y, m - 1, d, 0, 0, 0, 0)
  return Number.isFinite(dt.getTime()) ? dt.getTime() : null
}

function parseLocalDateEnd(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const [y, m, d] = value.split('-').map(Number)
  const dt = new Date(y, m - 1, d, 23, 59, 59, 999)
  return Number.isFinite(dt.getTime()) ? dt.getTime() : null
}

function formatBucketTick(epochMs: number, bucket: string): string {
  const d = new Date(epochMs)
  if (bucket === 'hour') {
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
  }
  if (bucket === 'month') {
    return d.toLocaleDateString(undefined, { month: 'short', year: '2-digit' })
  }
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function DeltaPill({
  delta,
  testId,
}: {
  delta: BotMetricsDelta | undefined
  testId?: string
}) {
  if (!delta || delta.absolute === null) return null
  const sign = delta.absolute > 0 ? '+' : ''
  const pct =
    delta.percent !== null && Number.isFinite(delta.percent)
      ? `${sign}${(delta.percent * 100).toFixed(1).replace(/\.0$/, '')}%`
      : delta.absolute === 0
        ? '0%'
        : 'new'
  const toneClass =
    delta.absolute > 0
      ? 'og-bdash__delta--up'
      : delta.absolute < 0
        ? 'og-bdash__delta--down'
        : ''
  return (
    <span className={cx('og-bdash__delta', toneClass)} data-testid={testId}>
      {pct} vs prior
    </span>
  )
}

function StackedSeriesChart({
  series,
  resolvedBucket,
  metric,
}: {
  series: readonly BotMetricsTimeSeriesBucket[]
  resolvedBucket: string
  metric: 'cost' | 'tokens'
}) {
  const legendKeys = useMemo(() => {
    const totals = new Map<string, { key: string; label: string; value: number }>()
    for (const bucket of series) {
      for (const seg of bucket.segments) {
        const val = metric === 'cost' ? seg.knownCostUsd : seg.totalTokens
        const prev = totals.get(seg.key)
        if (prev) prev.value += val
        else totals.set(seg.key, { key: seg.key, label: seg.label, value: val })
      }
    }
    return [...totals.values()]
      .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label))
      .slice(0, 8)
  }, [series, metric])

  const colorIndexByKey = useMemo(() => {
    const map = new Map<string, number>()
    legendKeys.forEach((item, idx) => map.set(item.key, idx % 8))
    return map
  }, [legendKeys])

  if (series.length === 0) {
    return <div className="og-bdash__empty-inline">No time-series data in the selected range.</div>
  }

  const width = 640
  const height = 180
  const padLeft = 56
  const padRight = 12
  const padTop = 12
  const padBottom = 26
  const plotW = width - padLeft - padRight
  const plotH = height - padTop - padBottom

  const maxVal = Math.max(
    1e-9,
    ...series.map((b) => (metric === 'cost' ? b.knownCostUsd : b.totalTokens)),
  )
  const slotW = plotW / Math.max(1, series.length)
  const barW = Math.max(6, Math.min(34, slotW * 0.68))

  const yTicks = [0, 0.5, 1]
  const xStep = Math.max(1, Math.ceil(series.length / 6))

  return (
    <div className="og-bdash__chart-wrap">
      <svg
        className="og-bdash__chart-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={metric === 'cost' ? 'Cost over time stacked chart' : 'Tokens over time stacked chart'}
        data-testid="bots-dashboard-series-chart"
      >
        {yTicks.map((ratio) => {
          const y = padTop + plotH * (1 - ratio)
          const tickVal = maxVal * ratio
          const label = metric === 'cost' ? formatUsdCost(tickVal) : formatTokenCount(tickVal)
          return (
            <g key={ratio}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={y}
                y2={y}
                className="og-bdash__chart-grid-line"
              />
              <text x={padLeft - 6} y={y + 3} textAnchor="end" className="og-bdash__chart-axis-text">
                {label}
              </text>
            </g>
          )
        })}

        {series.map((bucket, idx) => {
          const x = padLeft + idx * slotW + (slotW - barW) / 2
          let cursorY = padTop + plotH
          const orderedSegs = bucket.segments.filter((seg) =>
            (metric === 'cost' ? seg.knownCostUsd : seg.totalTokens) > 0,
          )
          const tickLabel = formatBucketTick(bucket.bucketStart, resolvedBucket)
          return (
            <g key={bucket.bucketStart}>
              {orderedSegs.map((seg) => {
                const v = metric === 'cost' ? seg.knownCostUsd : seg.totalTokens
                const segH = Math.max(1, (v / maxVal) * plotH)
                cursorY -= segH
                const colorIdx = colorIndexByKey.get(seg.key) ?? 7
                return (
                  <rect
                    key={seg.key}
                    x={x}
                    y={Math.max(padTop, cursorY)}
                    width={barW}
                    height={segH}
                    rx={1.5}
                    className={`og-bdash__seg-${colorIdx}`}
                  >
                    <title>
                      {`${tickLabel} · ${seg.label}: ${
                        metric === 'cost' ? formatUsdCost(seg.knownCostUsd) : `${formatTokenCount(seg.totalTokens)} tok`
                      } (${seg.requestCount} req)`}
                    </title>
                  </rect>
                )
              })}
              {idx % xStep === 0 && (
                <text
                  x={x + barW / 2}
                  y={height - 6}
                  textAnchor="middle"
                  className="og-bdash__chart-axis-text"
                >
                  {tickLabel}
                </text>
              )}
            </g>
          )
        })}
      </svg>

      {legendKeys.length > 0 && (
        <div className="og-bdash__legend" data-testid="bots-dashboard-series-legend">
          {legendKeys.map((item, idx) => (
            <span key={item.key} className="og-bdash__legend-item">
              <span className={`og-bdash__legend-swatch og-bdash__seg-${idx % 8}`} aria-hidden />
              <span>{item.label}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}

function CacheHealthCharts({
  series,
  resolvedBucket,
}: {
  series: readonly BotMetricsTimeSeriesBucket[]
  resolvedBucket: string
}) {
  if (series.length === 0) {
    return <div className="og-bdash__empty-inline">No cache activity in the selected range.</div>
  }

  const width = 640
  const hitHeight = 148
  const barHeight = 160
  const padLeft = 52
  const padRight = 14
  const padTop = 14
  const padBottom = 24
  const plotW = width - padLeft - padRight
  const hitPlotH = hitHeight - padTop - padBottom
  const barPlotH = barHeight - padTop - padBottom
  const slotW = plotW / Math.max(1, series.length)
  const barW = Math.max(6, Math.min(34, slotW * 0.64))
  const xStep = Math.max(1, Math.ceil(series.length / 6))

  // Build contiguous line segments (breaking across N/A buckets so missing/unavailable data is never interpolated)
  const polylineSegments: string[] = []
  let currentPoints: string[] = []
  for (let i = 0; i < series.length; i++) {
    const b = series[i]
    const cxPos = padLeft + i * slotW + slotW / 2
    if (b.cacheHitRate !== null) {
      const cyPos = padTop + hitPlotH * (1 - Math.max(0, Math.min(1, b.cacheHitRate)))
      currentPoints.push(`${cxPos.toFixed(1)},${cyPos.toFixed(1)}`)
    } else if (currentPoints.length > 0) {
      if (currentPoints.length >= 2) polylineSegments.push(currentPoints.join(' '))
      currentPoints = []
    }
  }
  if (currentPoints.length >= 2) polylineSegments.push(currentPoints.join(' '))

  const maxPromptTokens = Math.max(
    1,
    ...series.map((b) =>
      b.cacheReportedPromptInputTokens > 0
        ? b.cacheReportedPromptInputTokens
        : b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens,
    ),
  )

  return (
    <div className="og-bdash__cache-charts">
      <div className="og-bdash__chart-wrap">
        <div className="og-bdash__chart-subhead">Cache hit-rate trend (reported requests only; N/A buckets excluded)</div>
        <svg
          className="og-bdash__chart-svg og-bdash__chart-svg--compact"
          viewBox={`0 0 ${width} ${hitHeight}`}
          role="img"
          aria-label="Cache hit rate over time chart"
          data-testid="bots-dashboard-cache-hit-chart"
        >
          {[0, 0.5, 1].map((ratio) => {
            const y = padTop + hitPlotH * (1 - ratio)
            return (
              <g key={ratio}>
                <line x1={padLeft} x2={width - padRight} y1={y} y2={y} className="og-bdash__chart-grid-line" />
                <text x={padLeft - 6} y={y + 3} textAnchor="end" className="og-bdash__chart-axis-text">
                  {`${Math.round(ratio * 100)}%`}
                </text>
              </g>
            )
          })}

          {polylineSegments.map((pts, idx) => (
            <polyline key={idx} points={pts} className="og-bdash__cache-line" />
          ))}

          {series.map((b, idx) => {
            const cxPos = padLeft + idx * slotW + slotW / 2
            const tickLabel = formatBucketTick(b.bucketStart, resolvedBucket)
            if (b.cacheHitRate === null) {
              const naY = padTop + hitPlotH - 6
              return (
                <g key={b.bucketStart} data-testid="cache-chart-na-bucket">
                  <rect
                    x={cxPos - barW / 2}
                    y={padTop}
                    width={barW}
                    height={hitPlotH}
                    rx={2}
                    className="og-bdash__cache-na-band"
                  >
                    <title>{`${tickLabel} · Cache hit rate: N/A (${b.cacheUnavailableRequestCount} unavailable, ${b.cacheEstimatedRequestCount} estimated)`}</title>
                  </rect>
                  <text x={cxPos} y={naY} textAnchor="middle" className="og-bdash__cache-na-text">
                    N/A
                  </text>
                  {idx % xStep === 0 && (
                    <text x={cxPos} y={hitHeight - 5} textAnchor="middle" className="og-bdash__chart-axis-text">
                      {tickLabel}
                    </text>
                  )}
                </g>
              )
            }
            const cyPos = padTop + hitPlotH * (1 - Math.max(0, Math.min(1, b.cacheHitRate)))
            return (
              <g key={b.bucketStart}>
                {b.cacheAnomalyCount > 0 && (
                  <circle cx={cxPos} cy={cyPos} r={6.5} className="og-bdash__cache-dot-anomaly" />
                )}
                <circle cx={cxPos} cy={cyPos} r={3.5} className="og-bdash__cache-dot">
                  <title>
                    {`${tickLabel} · Hit rate: ${formatCacheHitRate(b.cacheHitRate)} (${b.cacheReportedRequestCount} reported${
                      b.cacheAnomalyCount > 0 ? `, ${b.cacheAnomalyCount} anomaly` : ''
                    })`}
                  </title>
                </circle>
                {idx % xStep === 0 && (
                  <text x={cxPos} y={hitHeight - 5} textAnchor="middle" className="og-bdash__chart-axis-text">
                    {tickLabel}
                  </text>
                )}
              </g>
            )
          })}
        </svg>
      </div>

      <div className="og-bdash__chart-wrap">
        <div className="og-bdash__chart-subhead">Prompt input token composition (cached read / cache write / uncached input / N/A)</div>
        <svg
          className="og-bdash__chart-svg og-bdash__chart-svg--compact"
          viewBox={`0 0 ${width} ${barHeight}`}
          role="img"
          aria-label="Prompt input token breakdown chart"
          data-testid="bots-dashboard-cache-breakdown-chart"
        >
          {[0, 0.5, 1].map((ratio) => {
            const y = padTop + barPlotH * (1 - ratio)
            return (
              <g key={ratio}>
                <line x1={padLeft} x2={width - padRight} y1={y} y2={y} className="og-bdash__chart-grid-line" />
                <text x={padLeft - 6} y={y + 3} textAnchor="end" className="og-bdash__chart-axis-text">
                  {formatTokenCount(maxPromptTokens * ratio)}
                </text>
              </g>
            )
          })}

          {series.map((b, idx) => {
            const x = padLeft + idx * slotW + (slotW - barW) / 2
            const tickLabel = formatBucketTick(b.bucketStart, resolvedBucket)
            const hasReported = b.cacheReportedPromptInputTokens > 0
            if (!hasReported) {
              const fallbackTok = b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens
              const h = fallbackTok > 0 ? Math.max(4, (fallbackTok / maxPromptTokens) * barPlotH) : 0
              return (
                <g key={b.bucketStart}>
                  {h > 0 && (
                    <rect
                      x={x}
                      y={padTop + barPlotH - h}
                      width={barW}
                      height={h}
                      rx={1.5}
                      className="og-bdash__cache-bar-na"
                    >
                      <title>{`${tickLabel} · Cache metrics N/A (${formatTokenCount(fallbackTok)} tok across ${b.requestCount} req)`}</title>
                    </rect>
                  )}
                  {idx % xStep === 0 && (
                    <text x={x + barW / 2} y={barHeight - 5} textAnchor="middle" className="og-bdash__chart-axis-text">
                      {tickLabel}
                    </text>
                  )}
                </g>
              )
            }

            let cursorY = padTop + barPlotH
            const parts: Array<{ key: string; label: string; tokens: number; cls: string }> = [
              { key: 'read', label: 'Cache read', tokens: b.cacheReportedReadTokens, cls: 'og-bdash__cache-bar-read' },
              { key: 'write', label: 'Cache write', tokens: b.cacheReportedWriteTokens, cls: 'og-bdash__cache-bar-write' },
              {
                key: 'uncached',
                label: 'Uncached input',
                tokens: b.cacheReportedUncachedInputTokens,
                cls: 'og-bdash__cache-bar-uncached',
              },
            ]

            return (
              <g key={b.bucketStart}>
                {parts
                  .filter((p) => p.tokens > 0)
                  .map((p) => {
                    const segH = Math.max(1, (p.tokens / maxPromptTokens) * barPlotH)
                    cursorY -= segH
                    return (
                      <rect
                        key={p.key}
                        x={x}
                        y={Math.max(padTop, cursorY)}
                        width={barW}
                        height={segH}
                        rx={1.5}
                        className={p.cls}
                      >
                        <title>{`${tickLabel} · ${p.label}: ${formatTokenCount(p.tokens)} tok`}</title>
                      </rect>
                    )
                  })}
                {idx % xStep === 0 && (
                  <text x={x + barW / 2} y={barHeight - 5} textAnchor="middle" className="og-bdash__chart-axis-text">
                    {tickLabel}
                  </text>
                )}
              </g>
            )
          })}
        </svg>

        <div className="og-bdash__legend" data-testid="bots-dashboard-cache-legend">
          <span className="og-bdash__legend-item">
            <span className="og-bdash__legend-swatch og-bdash__cache-bar-read" aria-hidden />
            <span>Cache read</span>
          </span>
          <span className="og-bdash__legend-item">
            <span className="og-bdash__legend-swatch og-bdash__cache-bar-write" aria-hidden />
            <span>Cache write</span>
          </span>
          <span className="og-bdash__legend-item">
            <span className="og-bdash__legend-swatch og-bdash__cache-bar-uncached" aria-hidden />
            <span>Uncached input</span>
          </span>
          <span className="og-bdash__legend-item">
            <span className="og-bdash__legend-swatch og-bdash__cache-bar-na" aria-hidden />
            <span>N/A (unavailable / estimated)</span>
          </span>
        </div>
      </div>
    </div>
  )
}

function DirectDelegatedShareBar({
  directValue,
  delegatedValue,
  label,
}: {
  directValue: number
  delegatedValue: number
  label: string
}) {
  const total = directValue + delegatedValue
  const directW = total > 0 ? (directValue / total) * 400 : 0
  const delegatedW = total > 0 ? Math.max(0, 400 - directW) : 0
  return (
    <svg
      className="og-bdash__share-svg"
      viewBox="0 0 400 20"
      role="img"
      aria-label={label}
      data-testid="bots-dashboard-share-bar"
    >
      <rect x={0} y={2} width={400} height={16} rx={4} className="og-bdash__share-track" />
      {directW > 0 && <rect x={0} y={2} width={directW} height={16} rx={4} className="og-bdash__share-root" />}
      {delegatedW > 0 && (
        <rect x={directW} y={2} width={delegatedW} height={16} rx={2} className="og-bdash__share-delegated" />
      )}
    </svg>
  )
}

function depthClassName(depth: number): string {
  const clamped = Math.max(0, Math.min(6, Math.floor(depth)))
  return `og-bdash__depth-${clamped}`
}

function TurnTreeNode({
  node,
  collapsed,
  onToggleCollapse,
  onOpenBotActivity,
  onInspectExchange,
}: {
  node: BotMetricsTurnNode
  collapsed: ReadonlySet<string>
  onToggleCollapse: (turnId: string) => void
  onOpenBotActivity: (botId: string) => void
  onInspectExchange: (
    botId: string,
    exchangeId: string,
    options?: { initialTab?: 'request' | 'cache'; allowMetricsOnly?: boolean },
  ) => void
}) {
  const hasChildren = node.children.length > 0
  const isCollapsed = collapsed.has(node.turnId)
  const statusTone =
    node.status === 'failed'
      ? 'og-bdash__badge--danger'
      : node.status === 'aborted' || node.status === 'interrupted'
        ? 'og-bdash__badge--warn'
        : node.status === 'running'
          ? 'og-bdash__badge--info'
          : 'og-bdash__badge--success'

  return (
    <>
      <div
        className={cx('og-bdash__turn-node', depthClassName(node.delegationDepth))}
        data-testid="bots-dashboard-turn-node"
        data-turn-id={node.turnId}
        data-depth={node.delegationDepth}
        data-cause-kind={node.causeKind}
      >
        <div className="og-bdash__turn-top">
          <div className="og-bdash__turn-left">
            {hasChildren ? (
              <button
                type="button"
                className="og-bdash__expand-btn"
                aria-label={isCollapsed ? 'Expand child turns' : 'Collapse child turns'}
                aria-expanded={!isCollapsed}
                onClick={() => onToggleCollapse(node.turnId)}
              >
                {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
              </button>
            ) : (
              <GitBranch size={13} aria-hidden />
            )}
            <strong data-testid="turn-bot-name">{node.botName}</strong>
            {node.parentBotName && (
              <span className="og-bdash__badge">from {node.parentBotName}</span>
            )}
            <span className="og-bdash__badge og-bdash__badge--info" data-testid="turn-cause-badge">
              {formatCauseKindLabel(node.causeKind)}
            </span>
            <span className="og-bdash__badge">
              Trigger: {formatTriggerKindLabel(node.triggerKind)}
            </span>
            <span className={cx('og-bdash__badge', statusTone)}>{node.status}</span>
            {node.cliAgentId && (
              <span
                className="og-bdash__badge og-bdash__badge--ai"
                title="CLI agent session causation link (native CLI harness LLM tokens/cost out of scope in v1)"
                data-testid="turn-cli-agent-link"
              >
                <Terminal size={11} aria-hidden />
                CLI agent {node.cliAgentId.slice(0, 12)}
              </span>
            )}
            {node.directUnknownCostCount > 0 && (
              <span className="og-bdash__badge og-bdash__badge--warn">Unknown cost</span>
            )}
            {node.directEstimatedUsageCount > 0 && (
              <span className="og-bdash__badge og-bdash__badge--warn">Estimated usage</span>
            )}
            <span className="og-bdash__badge" data-testid="turn-cache-badge">
              Cache {formatCacheHitRate(node.directCacheHitRate)}
            </span>
            {node.directCacheAnomalyCount > 0 && (
              <span className="og-bdash__badge og-bdash__badge--danger" data-testid="turn-cache-anomaly-badge">
                <AlertTriangle size={11} aria-hidden />
                Cache anomaly ({node.directCacheAnomalyCount})
              </span>
            )}
          </div>
          <span className="og-bdash__card-note mono" title={fullDateTime(node.startedAt)}>
            {relativeTime(node.startedAt)} · {formatMetricLatency(node.durationMs)}
          </span>
        </div>

        <div className="og-bdash__turn-metrics">
          <span data-testid="turn-direct-metrics">
            Direct: {formatTokenCount(node.directTokens)} tok /{' '}
            {formatUsdCost(node.directKnownCostUsd, {
              hasUnknown: node.directUnknownCostCount > 0,
              unknownCount: node.directUnknownCostCount,
              totalCount: node.exchangeCount,
            })}
          </span>
          <span data-testid="turn-inclusive-metrics">
            Inclusive: {formatTokenCount(node.inclusiveTokens)} tok /{' '}
            {formatUsdCost(node.inclusiveKnownCostUsd, {
              hasUnknown: node.inclusiveUnknownCostCount > 0,
              unknownCount: node.inclusiveUnknownCostCount,
              totalCount: node.inclusiveExchangeCount,
            })}
          </span>
          <span>Exchanges: {node.exchangeCount}</span>
          <span>Tool calls: {node.toolCallCount}</span>
          {node.directCacheSavingsUsd !== null && node.directCacheSavingsUsd > 0 && (
            <span>Cache saved: {formatUsdCost(node.directCacheSavingsUsd)}</span>
          )}
          {node.steerCount > 0 && <span>Steers: {node.steerCount}</span>}
          {node.causeRef && <span title={node.causeRef}>Ref: {node.causeRef}</span>}
        </div>

        {node.errorMessage && (
          <div className="og-bdash__turn-error">
            {node.errorCategory ? `[${node.errorCategory}] ` : ''}
            {node.errorMessage}
          </div>
        )}

        <div className="og-bdash__turn-actions">
          <button
            type="button"
            className="og-bdash__link-btn"
            data-testid="turn-open-activity"
            onClick={() => onOpenBotActivity(node.botId)}
          >
            <Activity size={12} aria-hidden />
            Activity log
          </button>
          {node.exchanges.slice(0, 6).map((ex, idx) => (
            <button
              key={ex.exchangeId}
              type="button"
              className={cx('og-bdash__link-btn', ex.isCacheAnomaly && 'og-bdash__link-btn--danger')}
              data-testid="turn-inspect-exchange"
              data-exchange-id={ex.exchangeId}
              data-has-retained={ex.hasRetainedExchange ? 'true' : 'false'}
              onClick={() =>
                onInspectExchange(node.botId, ex.exchangeId, {
                  initialTab: !ex.hasRetainedExchange || ex.isCacheAnomaly ? 'cache' : 'request',
                  allowMetricsOnly: true,
                })
              }
            >
              <ExternalLink size={12} aria-hidden />
              {`Inspect #${idx + 1} (${ex.source} · ${formatCacheHitRate(ex.cacheHitRate)}${
                ex.isCacheAnomaly ? ' · Anomaly' : ''
              }${!ex.hasRetainedExchange ? ' · metrics only' : ''})`}
            </button>
          ))}
        </div>
      </div>

      {hasChildren &&
        !isCollapsed &&
        node.children.map((child) => (
          <TurnTreeNode
            key={child.turnId}
            node={child}
            collapsed={collapsed}
            onToggleCollapse={onToggleCollapse}
            onOpenBotActivity={onOpenBotActivity}
            onInspectExchange={onInspectExchange}
          />
        ))}
    </>
  )
}

export function BotsDashboardView() {
  const [activeTab, setActiveTab] = useState<BotDashboardTab>('overview')
  const [preset, setPreset] = useState<BotMetricsDatePreset>('7d')
  const [customFrom, setCustomFrom] = useState<string>(() => toDateInputValue(Date.now() - 7 * 86_400_000))
  const [customTo, setCustomTo] = useState<string>(() => toDateInputValue(Date.now()))
  const [bucket, setBucket] = useState<BotMetricsTimeBucket>('auto')
  const [groupBy, setGroupBy] = useState<BotMetricsSeriesGroupBy>('bot')
  const [toolsGroupBy, setToolsGroupBy] = useState<BotToolSeriesGroupBy>('tool')
  const [toolsCategoryFilter, setToolsCategoryFilter] = useState<string>('')
  const [skillsGroupBy, setSkillsGroupBy] = useState<BotSkillSeriesGroupBy>('skill')
  const [seriesMetric, setSeriesMetric] = useState<'cost' | 'tokens'>('tokens')
  const [compareMode, setCompareMode] = useState<'none' | 'previous' | 'custom'>('none')
  const [compareFrom, setCompareFrom] = useState<string>(() => toDateInputValue(Date.now() - 14 * 86_400_000))
  const [compareTo, setCompareTo] = useState<string>(() => toDateInputValue(Date.now() - 7 * 86_400_000))

  const [selectedBotIds, setSelectedBotIds] = useState<string[]>([])
  const [provider, setProvider] = useState<string>('')
  const [model, setModel] = useState<string>('')
  const [apiProtocol, setApiProtocol] = useState<string>('')
  const [reasoningLevel, setReasoningLevel] = useState<string>('')
  const [source, setSource] = useState<string>('')
  const [includeHelpers, setIncludeHelpers] = useState<boolean>(true)
  const [triggerKind, setTriggerKind] = useState<string>('')
  const [causeKind, setCauseKind] = useState<string>('')
  const [parentBotId, setParentBotId] = useState<string>('')
  const [childBotId, setChildBotId] = useState<string>('')
  const [depthFilter, setDepthFilter] = useState<string>('')

  const [dashboard, setDashboard] = useState<BotMetricsDashboardData | null>(null)
  const [toolsDashboard, setToolsDashboard] = useState<BotToolsMetricsDashboardData | null>(null)
  const [skillsDashboard, setSkillsDashboard] = useState<BotSkillsMetricsDashboardData | null>(null)
  const [tracesResult, setTracesResult] = useState<BotMetricsTraceListResult | null>(null)
  const [selectedTraceId, setSelectedTraceId] = useState<string | null>(null)
  const [traceDetail, setTraceDetail] = useState<BotMetricsTraceDetail | null>(null)
  const [collapsedTurns, setCollapsedTurns] = useState<Set<string>>(() => new Set())
  const [loading, setLoading] = useState<boolean>(true)
  const [toolsLoading, setToolsLoading] = useState<boolean>(false)
  const [skillsLoading, setSkillsLoading] = useState<boolean>(false)
  const [error, setError] = useState<string>('')
  const [refreshTick, setRefreshTick] = useState<number>(0)

  const recordAiMetricsSetting = useApp((state) => state.settings.bots.recordAiMetrics)

  const query = useMemo<BotMetricsQuery>(() => {
    const nowMs = Date.now()
    let range: { from: number; to: number }
    if (preset === 'custom') {
      const f = parseLocalDateStart(customFrom)
      const t = parseLocalDateEnd(customTo)
      range =
        f !== null && t !== null
          ? { from: Math.min(f, t), to: Math.max(f, t) }
          : computeDatePresetRange('7d', nowMs)
    } else {
      range = computeDatePresetRange(preset, nowMs)
    }

    let compare: BotMetricsQuery['compare'] = null
    if (compareMode === 'previous') {
      compare = { mode: 'previous' }
    } else if (compareMode === 'custom') {
      const cf = parseLocalDateStart(compareFrom)
      const ct = parseLocalDateEnd(compareTo)
      if (cf !== null && ct !== null) {
        compare = { mode: 'custom', from: Math.min(cf, ct), to: Math.max(cf, ct) }
      }
    }

    let delegationDepth: number | null = null
    let minDelegationDepth: number | null = null
    if (depthFilter === 'delegated') {
      minDelegationDepth = 1
    } else if (depthFilter !== '') {
      const parsed = Number.parseInt(depthFilter, 10)
      if (Number.isFinite(parsed) && parsed >= 0) delegationDepth = parsed
    }

    return {
      from: range.from,
      to: range.to,
      bucket,
      groupBy,
      compare,
      ...(selectedBotIds.length > 0 ? { botIds: selectedBotIds } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(apiProtocol ? { api: apiProtocol } : {}),
      ...(reasoningLevel ? { reasoningLevel } : {}),
      ...(source ? { source: source as BotAiExchangeSource } : {}),
      includeHelpers,
      ...(triggerKind ? { triggerKind: triggerKind as BotRootTriggerKind } : {}),
      ...(causeKind ? { causeKind: causeKind as BotTurnCauseKind } : {}),
      ...(parentBotId ? { parentBotId } : {}),
      ...(childBotId ? { childBotId } : {}),
      ...(delegationDepth !== null ? { delegationDepth } : {}),
      ...(minDelegationDepth !== null ? { minDelegationDepth } : {}),
    }
    // `refreshTick` intentionally recomputes preset `Date.now()` bounds on live refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    preset,
    customFrom,
    customTo,
    bucket,
    groupBy,
    compareMode,
    compareFrom,
    compareTo,
    selectedBotIds,
    provider,
    model,
    apiProtocol,
    reasoningLevel,
    source,
    includeHelpers,
    triggerKind,
    causeKind,
    parentBotId,
    childBotId,
    depthFilter,
    refreshTick,
  ])

  const loadGenRef = useRef(0)

  const loadData = useCallback(async () => {
    const gen = ++loadGenRef.current
    setLoading(true)
    setError('')
    try {
      const [dash, traces] = await Promise.all([
        api.bots.getMetricsDashboard(query),
        api.bots.listMetricsTraces({ ...query, limit: 50, offset: 0 }),
      ])
      if (gen !== loadGenRef.current) return
      setDashboard(dash)
      setTracesResult(traces)
      setSelectedTraceId((prev) => {
        if (prev && traces.traces.some((t) => t.traceId === prev)) return prev
        return traces.traces[0]?.traceId ?? null
      })
    } catch (err) {
      if (gen !== loadGenRef.current) return
      setError(errorMessage(err))
    } finally {
      if (gen === loadGenRef.current) setLoading(false)
    }
  }, [query])

  useEffect(() => {
    void loadData()
  }, [loadData])

  const toolsLoadGenRef = useRef(0)
  const loadToolsData = useCallback(async () => {
    const gen = ++toolsLoadGenRef.current
    setToolsLoading(true)
    setError('')
    try {
      const data = await api.bots.getToolsMetricsDashboard({
        ...query,
        groupBy: toolsGroupBy,
        ...(toolsCategoryFilter ? { category: toolsCategoryFilter } : {}),
      })
      if (gen !== toolsLoadGenRef.current) return
      setToolsDashboard(data)
    } catch (err) {
      if (gen !== toolsLoadGenRef.current) return
      setError(errorMessage(err))
    } finally {
      if (gen === toolsLoadGenRef.current) setToolsLoading(false)
    }
  }, [query, toolsGroupBy, toolsCategoryFilter])

  useEffect(() => {
    if (activeTab === 'tools') {
      void loadToolsData()
    }
  }, [activeTab, loadToolsData])

  const skillsLoadGenRef = useRef(0)
  const loadSkillsData = useCallback(async () => {
    const gen = ++skillsLoadGenRef.current
    setSkillsLoading(true)
    setError('')
    try {
      const data = await api.bots.getSkillsMetricsDashboard({
        ...query,
        groupBy: skillsGroupBy,
      })
      if (gen !== skillsLoadGenRef.current) return
      setSkillsDashboard(data)
    } catch (err) {
      if (gen !== skillsLoadGenRef.current) return
      setError(errorMessage(err))
    } finally {
      if (gen === skillsLoadGenRef.current) setSkillsLoading(false)
    }
  }, [query, skillsGroupBy])

  useEffect(() => {
    if (activeTab === 'skills') {
      void loadSkillsData()
    }
  }, [activeTab, loadSkillsData])

  useEffect(() => {
    if (!selectedTraceId) {
      setTraceDetail(null)
      return
    }
    let cancelled = false
    void api.bots
      .getMetricsTraceDetail(selectedTraceId, { includeHelpers })
      .then((detail) => {
        if (!cancelled) setTraceDetail(detail)
      })
      .catch(() => {
        if (!cancelled) setTraceDetail(null)
      })
    return () => {
      cancelled = true
    }
  }, [selectedTraceId, includeHelpers, refreshTick])

  // Debounced live refresh when new bot metrics arrive over IPC.
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useAppEvent('bots:metrics', () => {
    if (debounceTimerRef.current !== null) clearTimeout(debounceTimerRef.current)
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null
      setRefreshTick((t) => t + 1)
    }, 250)
  })
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) clearTimeout(debounceTimerRef.current)
    }
  }, [])

  const resetFilters = () => {
    setPreset('7d')
    setBucket('auto')
    setGroupBy('bot')
    setToolsGroupBy('tool')
    setToolsCategoryFilter('')
    setSkillsGroupBy('skill')
    setCompareMode('none')
    setSelectedBotIds([])
    setProvider('')
    setModel('')
    setApiProtocol('')
    setReasoningLevel('')
    setSource('')
    setIncludeHelpers(true)
    setTriggerKind('')
    setCauseKind('')
    setParentBotId('')
    setChildBotId('')
    setDepthFilter('')
  }

  const toggleBotSelection = (botId: string) => {
    setSelectedBotIds((prev) => (prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId]))
  }

  const toggleTurnCollapse = useCallback((turnId: string) => {
    setCollapsedTurns((prev) => {
      const next = new Set(prev)
      if (next.has(turnId)) next.delete(turnId)
      else next.add(turnId)
      return next
    })
  }, [])

  const openBotActivity = useCallback((botId: string) => {
    const act = useActivity.getState()
    act.setScope('bot')
    act.setSelectedBotId(botId)
    useApp.getState().showActivity()
  }, [])

  const inspectExchange = useCallback(
    (
      botId: string,
      exchangeId: string,
      options?: { initialTab?: 'request' | 'cache'; allowMetricsOnly?: boolean },
    ) => {
      const act = useActivity.getState()
      act.setScope('bot')
      act.setSelectedBotId(botId)
      act.openInspector(exchangeId, {
        initialTab: options?.initialTab,
        allowMetricsOnly: options?.allowMetricsOnly ?? true,
      })
      useApp.getState().showActivity()
    },
    [],
  )

  const kpis = dashboard?.kpis ?? null
  const comp = dashboard?.comparison ?? null
  const opts = dashboard?.filterOptions ?? toolsDashboard?.filterOptions ?? skillsDashboard?.filterOptions ?? null
  const activeDegraded =
    activeTab === 'tools'
      ? Boolean(toolsDashboard?.degraded)
      : activeTab === 'skills'
        ? Boolean(skillsDashboard?.degraded)
        : Boolean(dashboard?.degraded)
  const activeDegradedMessage =
    activeTab === 'tools'
      ? toolsDashboard?.degradedMessage
      : activeTab === 'skills'
        ? skillsDashboard?.degradedMessage
        : dashboard?.degradedMessage
  const recordingEnabled =
    activeTab === 'tools' && toolsDashboard
      ? toolsDashboard.recordingEnabled
      : activeTab === 'skills' && skillsDashboard
        ? skillsDashboard.recordingEnabled
        : dashboard
          ? dashboard.recordingEnabled
          : recordAiMetricsSetting
  const isEmpty = !loading && dashboard && !dashboard.degraded && dashboard.kpis.requestCount === 0
  const anyLoading = activeTab === 'tools' ? toolsLoading : activeTab === 'skills' ? skillsLoading : loading

  return (
    <div className="og-bdash" data-testid="bots-dashboard-view">
      <header className="og-bdash__header">
        <div className="og-bdash__title-group">
          <BarChart3 className="og-bdash__title-icon" aria-hidden />
          <h1 className="og-bdash__title">Bots Dashboard</h1>
          <span className="og-bdash__subtitle">AI usage, cost, tool &amp; skill analytics, and delegation lineage</span>
        </div>
        <div className="og-bdash__header-actions">
          {recordingEnabled ? (
            <span className="og-bdash__live-pill" data-testid="bots-dashboard-recording-status">
              <span className="og-bdash__live-dot" aria-hidden />
              Recording metrics
            </span>
          ) : (
            <span className="og-bdash__paused-pill" data-testid="bots-dashboard-recording-status">
              Recording paused
            </span>
          )}
          <Button
            size="sm"
            variant="ghost"
            icon={Settings}
            onClick={() => useApp.getState().showPreferences('bots', undefined, 'diagnostics')}
            data-testid="bots-dashboard-open-prefs"
          >
            Metrics settings
          </Button>
          <Button
            size="sm"
            variant="default"
            icon={RefreshCw}
            disabled={anyLoading}
            onClick={() => setRefreshTick((t) => t + 1)}
            data-testid="bots-dashboard-refresh"
          >
            Refresh
          </Button>
        </div>
      </header>

      <nav className="og-bdash__tabs" role="tablist" aria-label="Bots Dashboard views" data-testid="bots-dashboard-tabs">
        <button
          type="button"
          role="tab"
          id="bdash-tab-overview"
          aria-selected={activeTab === 'overview'}
          aria-controls="bdash-panel-overview"
          className={cx('og-bdash__tab', activeTab === 'overview' && 'og-bdash__tab--active')}
          onClick={() => setActiveTab('overview')}
          data-testid="bots-dashboard-tab-overview"
        >
          <BarChart3 size={14} aria-hidden />
          Overview
        </button>
        <button
          type="button"
          role="tab"
          id="bdash-tab-tools"
          aria-selected={activeTab === 'tools'}
          aria-controls="bdash-panel-tools"
          className={cx('og-bdash__tab', activeTab === 'tools' && 'og-bdash__tab--active')}
          onClick={() => setActiveTab('tools')}
          data-testid="bots-dashboard-tab-tools"
        >
          <Wrench size={14} aria-hidden />
          Tools
        </button>
        <button
          type="button"
          role="tab"
          id="bdash-tab-skills"
          aria-selected={activeTab === 'skills'}
          aria-controls="bdash-panel-skills"
          className={cx('og-bdash__tab', activeTab === 'skills' && 'og-bdash__tab--active')}
          onClick={() => setActiveTab('skills')}
          data-testid="bots-dashboard-tab-skills"
        >
          <BookOpen size={14} aria-hidden />
          Skills
        </button>
      </nav>

      <section className="og-bdash__filters" aria-label="Dashboard filters" data-testid="bots-dashboard-filters">
        <div className="og-bdash__filter-row">
          <div className="og-bdash__presets" role="group" aria-label="Date range">
            {BOT_METRICS_DATE_PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                className={cx('og-bdash__chip', preset === p && 'og-bdash__chip--active')}
                onClick={() => setPreset(p)}
                data-testid={`bots-dashboard-preset-${p}`}
              >
                {PRESET_LABELS[p]}
              </button>
            ))}
          </div>

          {preset === 'custom' && (
            <>
              <label className="og-bdash__field">
                From
                <input
                  type="date"
                  className="og-bdash__date-input"
                  value={customFrom}
                  onChange={(e) => setCustomFrom(e.target.value)}
                  data-testid="bots-dashboard-custom-from"
                />
              </label>
              <label className="og-bdash__field">
                To
                <input
                  type="date"
                  className="og-bdash__date-input"
                  value={customTo}
                  onChange={(e) => setCustomTo(e.target.value)}
                  data-testid="bots-dashboard-custom-to"
                />
              </label>
            </>
          )}

          <label className="og-bdash__field">
            Bucket
            <select
              className="og-bdash__select"
              value={bucket}
              onChange={(e) => setBucket(e.target.value as BotMetricsTimeBucket)}
              data-testid="bots-dashboard-bucket"
            >
              {BOT_METRICS_TIME_BUCKETS.map((b) => (
                <option key={b} value={b}>
                  {BUCKET_LABELS[b]}
                </option>
              ))}
            </select>
          </label>

          <label className="og-bdash__field">
            Compare
            <select
              className="og-bdash__select"
              value={compareMode}
              onChange={(e) => setCompareMode(e.target.value as 'none' | 'previous' | 'custom')}
              data-testid="bots-dashboard-compare"
            >
              <option value="none">No comparison</option>
              <option value="previous">Previous equal period</option>
              <option value="custom">Custom comparison range</option>
            </select>
          </label>

          {compareMode === 'custom' && (
            <>
              <label className="og-bdash__field">
                Compare from
                <input
                  type="date"
                  className="og-bdash__date-input"
                  value={compareFrom}
                  onChange={(e) => setCompareFrom(e.target.value)}
                  data-testid="bots-dashboard-compare-from"
                />
              </label>
              <label className="og-bdash__field">
                Compare to
                <input
                  type="date"
                  className="og-bdash__date-input"
                  value={compareTo}
                  onChange={(e) => setCompareTo(e.target.value)}
                  data-testid="bots-dashboard-compare-to"
                />
              </label>
            </>
          )}

          <Button
            size="sm"
            variant="ghost"
            icon={RotateCcw}
            onClick={resetFilters}
            data-testid="bots-dashboard-reset-filters"
          >
            Reset
          </Button>
        </div>

        <div className="og-bdash__filter-row">
          <label className="og-bdash__field">
            Provider
            <select
              className="og-bdash__select"
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
              data-testid="bots-dashboard-filter-provider"
            >
              <option value="">All providers</option>
              {(opts?.providers ?? []).map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>

          <label className="og-bdash__field">
            Model
            <select
              className="og-bdash__select"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              data-testid="bots-dashboard-filter-model"
            >
              <option value="">All models</option>
              {(opts?.models ?? []).map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>

          <label className="og-bdash__field">
            API
            <select
              className="og-bdash__select"
              value={apiProtocol}
              onChange={(e) => setApiProtocol(e.target.value)}
              data-testid="bots-dashboard-filter-api"
            >
              <option value="">All APIs</option>
              {(opts?.apis ?? []).map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </label>

          <label className="og-bdash__field">
            Reasoning
            <select
              className="og-bdash__select"
              value={reasoningLevel}
              onChange={(e) => setReasoningLevel(e.target.value)}
              data-testid="bots-dashboard-filter-reasoning"
            >
              <option value="">All levels</option>
              {(opts?.reasoningLevels ?? []).map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>

          <label className="og-bdash__field">
            Source
            <select
              className="og-bdash__select"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              data-testid="bots-dashboard-filter-source"
            >
              <option value="">All sources</option>
              <option value="chat">Chat</option>
              <option value="compaction">Compaction</option>
              <option value="image_description">Image description</option>
            </select>
          </label>

          <label className="og-bdash__field">
            Trigger
            <select
              className="og-bdash__select"
              value={triggerKind}
              onChange={(e) => setTriggerKind(e.target.value)}
              data-testid="bots-dashboard-filter-trigger"
            >
              <option value="">All triggers</option>
              <option value="user">User</option>
              <option value="routine">Routine</option>
              <option value="background_job">Background job</option>
              <option value="cli_agent_watch">CLI agent watch</option>
              <option value="team_card_watch">Team card watch</option>
              <option value="team_card_mention">Team card mention</option>
              <option value="team_card_reminder">Team card reminder</option>
              <option value="system">System</option>
            </select>
          </label>

          <label className="og-bdash__field">
            Cause
            <select
              className="og-bdash__select"
              value={causeKind}
              onChange={(e) => setCauseKind(e.target.value)}
              data-testid="bots-dashboard-filter-cause"
            >
              <option value="">All causes</option>
              <option value="user_prompt">User prompt</option>
              <option value="bot_message">Bot message</option>
              <option value="sub_bot_settle">Sub-bot settle</option>
              <option value="routine">Routine</option>
              <option value="background_job">Background job</option>
              <option value="cli_agent_watch">CLI agent watch</option>
              <option value="team_card_watch">Team card watch</option>
              <option value="team_card_mention">Team card mention</option>
              <option value="team_card_reminder">Team card reminder</option>
              <option value="queued_followup">Queued follow-up</option>
              <option value="system">System</option>
            </select>
          </label>

          <label className="og-bdash__field">
            Parent bot
            <select
              className="og-bdash__select"
              value={parentBotId}
              onChange={(e) => setParentBotId(e.target.value)}
              data-testid="bots-dashboard-filter-parent-bot"
            >
              <option value="">Any parent</option>
              {(opts?.bots ?? []).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>

          <label className="og-bdash__field">
            Child bot
            <select
              className="og-bdash__select"
              value={childBotId}
              onChange={(e) => setChildBotId(e.target.value)}
              data-testid="bots-dashboard-filter-child-bot"
            >
              <option value="">Any child</option>
              {(opts?.bots ?? []).map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>

          <label className="og-bdash__field">
            Depth
            <select
              className="og-bdash__select"
              value={depthFilter}
              onChange={(e) => setDepthFilter(e.target.value)}
              data-testid="bots-dashboard-filter-depth"
            >
              <option value="">All depths</option>
              <option value="0">Root (0)</option>
              <option value="delegated">Delegated (1+)</option>
              <option value="1">Depth 1</option>
              <option value="2">Depth 2</option>
              <option value="3">Depth 3</option>
            </select>
          </label>

          <label className="og-bdash__toggle-label">
            <input
              type="checkbox"
              checked={includeHelpers}
              onChange={(e) => setIncludeHelpers(e.target.checked)}
              data-testid="bots-dashboard-include-helpers"
            />
            Include helpers
          </label>
        </div>

        {(opts?.bots.length ?? 0) > 0 && (
          <div className="og-bdash__bots-bar" role="group" aria-label="Filter by bots">
            <span className="og-bdash__bots-label">Bots:</span>
            {opts!.bots.map((bot) => {
              const active = selectedBotIds.includes(bot.id)
              return (
                <button
                  key={bot.id}
                  type="button"
                  aria-pressed={active}
                  className={cx('og-bdash__chip', active && 'og-bdash__chip--active')}
                  onClick={() => toggleBotSelection(bot.id)}
                  data-testid={`bots-dashboard-bot-chip-${bot.id}`}
                >
                  {bot.name}
                </button>
              )
            })}
          </div>
        )}
      </section>

      <div className="og-bdash__body">
        <div className="og-bdash__banners">
          {error && (
            <Banner tone="danger" testId="bots-dashboard-error">
              {error}
            </Banner>
          )}
          {activeDegraded && (
            <Banner tone="warning" testId="bots-dashboard-degraded">
              {activeDegradedMessage || 'Bots database is currently in degraded mode. Metrics cannot be queried.'}
            </Banner>
          )}
          {!recordingEnabled && (
            <Banner tone="info" testId="bots-dashboard-paused-banner">
              New AI usage, cost, tool, and skill metric recording is turned off in Preferences › Bots › Diagnostics. Existing recorded metrics remain visible below.
            </Banner>
          )}
        </div>

        {activeTab === 'tools' ? (
          <div role="tabpanel" id="bdash-panel-tools" aria-labelledby="bdash-tab-tools">
            <BotsDashboardToolsTab
              data={toolsDashboard}
              loading={toolsLoading}
              groupBy={toolsGroupBy}
              categoryFilter={toolsCategoryFilter}
              onGroupByChange={setToolsGroupBy}
              onCategoryFilterChange={setToolsCategoryFilter}
              onResetFilters={resetFilters}
              onOpenBotActivity={openBotActivity}
              onInspectExchange={inspectExchange}
            />
          </div>
        ) : activeTab === 'skills' ? (
          <div role="tabpanel" id="bdash-panel-skills" aria-labelledby="bdash-tab-skills">
            <BotsDashboardSkillsTab
              data={skillsDashboard}
              loading={skillsLoading}
              groupBy={skillsGroupBy}
              onGroupByChange={setSkillsGroupBy}
              onResetFilters={resetFilters}
            />
          </div>
        ) : loading && !dashboard ? (
          <EmptyState title="Loading Bots Dashboard…" />
        ) : isEmpty ? (
          <EmptyState
            title="No AI metrics recorded for this range"
            actions={
              <Button size="sm" variant="default" onClick={resetFilters}>
                Reset filters
              </Button>
            }
          >
            Send a message to any bot or adjust the date range and filters to inspect token usage, cost, and delegation lineage.
          </EmptyState>
        ) : (
          kpis &&
          dashboard && (
            <div role="tabpanel" id="bdash-panel-overview" aria-labelledby="bdash-tab-overview" className="og-bdash__tab-stack">
              <section className="og-bdash__kpi-grid" aria-label="Key performance indicators" data-testid="bots-dashboard-kpis">
                <article className="og-bdash__kpi-card" data-testid="kpi-total-cost">
                  <div className="og-bdash__kpi-head">
                    <span className="og-bdash__kpi-label">Total Cost</span>
                    <DeltaPill delta={comp?.deltas.knownCostUsd} testId="kpi-cost-delta" />
                  </div>
                  <div className="og-bdash__kpi-value" data-testid="kpi-total-cost-value">
                    {formatUsdCost(kpis.knownCostUsd, {
                      hasUnknown: kpis.hasUnknownCost,
                      unknownCount: kpis.unknownCostCount,
                      totalCount: kpis.requestCount,
                    })}
                  </div>
                  <div className="og-bdash__badge-row">
                    {kpis.hasUnknownCost && (
                      <span className="og-bdash__badge og-bdash__badge--warn" data-testid="badge-unknown-cost">
                        {kpis.unknownCostCount} unpriced / unknown
                      </span>
                    )}
                    {kpis.providerCostCount > 0 && (
                      <span className="og-bdash__badge og-bdash__badge--success">
                        {kpis.providerCostCount} provider-billed
                      </span>
                    )}
                    {kpis.modelPriceCostCount > 0 && (
                      <span className="og-bdash__badge og-bdash__badge--info">
                        {kpis.modelPriceCostCount} model-priced
                      </span>
                    )}
                  </div>
                  <div className="og-bdash__kpi-sub">
                    <span>/req {formatUsdCost(kpis.costPerRequestUsd)}</span>
                    <span>/turn {formatUsdCost(kpis.costPerTurnUsd)}</span>
                    <span>/trace {formatUsdCost(kpis.costPerRootTraceUsd)}</span>
                    {kpis.cacheSavingsUsd !== null && (
                      <span>Cache saved {formatUsdCost(kpis.cacheSavingsUsd)}</span>
                    )}
                  </div>
                </article>

                <article className="og-bdash__kpi-card" data-testid="kpi-total-tokens">
                  <div className="og-bdash__kpi-head">
                    <span className="og-bdash__kpi-label">Total Tokens</span>
                    <DeltaPill delta={comp?.deltas.totalTokens} testId="kpi-tokens-delta" />
                  </div>
                  <div className="og-bdash__kpi-value" data-testid="kpi-total-tokens-value">
                    {formatTokenCount(kpis.totalTokens)}
                  </div>
                  <div className="og-bdash__badge-row">
                    {kpis.hasEstimatedUsage && (
                      <span className="og-bdash__badge og-bdash__badge--warn" data-testid="badge-estimated-usage">
                        {kpis.estimatedUsageCount} estimated
                      </span>
                    )}
                    <span className="og-bdash__badge" data-testid="kpi-cache-hit-badge">
                      Cache hit {formatCacheHitRate(kpis.cacheHitRate)}
                    </span>
                    {kpis.cacheAnomalyCount > 0 && (
                      <span className="og-bdash__badge og-bdash__badge--danger" data-testid="kpi-cache-anomaly-badge">
                        {kpis.cacheAnomalyCount} cache {kpis.cacheAnomalyCount === 1 ? 'anomaly' : 'anomalies'}
                      </span>
                    )}
                  </div>
                  <div className="og-bdash__kpi-sub">
                    <span>In {formatTokenCount(kpis.inputTokens)}</span>
                    <span>Out {formatTokenCount(kpis.outputTokens)}</span>
                    <span>Cache R {formatTokenCount(kpis.cacheReadTokens)}</span>
                    <span>Cache W {formatTokenCount(kpis.cacheWriteTokens)}</span>
                    {kpis.reasoningTokens > 0 && <span>Reason {formatTokenCount(kpis.reasoningTokens)}</span>}
                  </div>
                </article>

                <article className="og-bdash__kpi-card" data-testid="kpi-volume">
                  <div className="og-bdash__kpi-head">
                    <span className="og-bdash__kpi-label">Requests &amp; Turns</span>
                    <DeltaPill delta={comp?.deltas.requestCount} testId="kpi-requests-delta" />
                  </div>
                  <div className="og-bdash__kpi-value" data-testid="kpi-requests-value">
                    {kpis.requestCount} req · {kpis.turnCount} turns
                  </div>
                  <div className="og-bdash__kpi-sub">
                    <span>Traces {kpis.rootTraceCount}</span>
                    <span>Tok/req {formatTokenCount(kpis.tokensPerRequest)}</span>
                    <span>Tok/turn {formatTokenCount(kpis.tokensPerTurn)}</span>
                    <span>
                      Tools/turn {kpis.toolCallsPerTurn !== null ? kpis.toolCallsPerTurn.toFixed(1) : '—'}
                    </span>
                  </div>
                </article>

                <article className="og-bdash__kpi-card" data-testid="kpi-delegation">
                  <div className="og-bdash__kpi-head">
                    <span className="og-bdash__kpi-label">Delegation Share</span>
                    <DeltaPill delta={comp?.deltas.delegatedTokenShare} />
                  </div>
                  <div className="og-bdash__kpi-value" data-testid="kpi-delegated-share-value">
                    {formatMetricPercent(kpis.delegatedTokenShare)} delegated
                  </div>
                  <div className="og-bdash__kpi-sub">
                    <span>Root {formatTokenCount(kpis.directRootTokens)} tok</span>
                    <span>Delegated {formatTokenCount(kpis.delegatedTokens)} tok</span>
                    <span>
                      Avg fan-out {kpis.avgFanOut !== null ? kpis.avgFanOut.toFixed(2) : '—'}
                    </span>
                    <span>
                      Depth avg {kpis.avgDelegationDepth !== null ? kpis.avgDelegationDepth.toFixed(2) : '—'} / max{' '}
                      {kpis.maxDelegationDepth}
                    </span>
                  </div>
                </article>

                <article className="og-bdash__kpi-card" data-testid="kpi-reliability">
                  <div className="og-bdash__kpi-head">
                    <span className="og-bdash__kpi-label">Latency &amp; Reliability</span>
                    <DeltaPill delta={comp?.deltas.latencyP50Ms} />
                  </div>
                  <div className="og-bdash__kpi-value" data-testid="kpi-latency-value">
                    p50 {formatMetricLatency(kpis.latencyP50Ms)} · p95 {formatMetricLatency(kpis.latencyP95Ms)}
                  </div>
                  <div className="og-bdash__kpi-sub">
                    <span>Err {formatMetricPercent(kpis.errorRate)} ({kpis.errorCount})</span>
                    <span>Abort {formatMetricPercent(kpis.abortRate)} ({kpis.abortCount})</span>
                    <span>Retry {formatMetricPercent(kpis.retryRate)} ({kpis.retryExchangeCount})</span>
                  </div>
                </article>
              </section>

              <section
                className="og-bdash__grid-2"
                aria-label="Input cache health and anomalies"
                data-testid="bots-dashboard-cache-health"
              >
                <div className="og-bdash__card" data-testid="bots-dashboard-cache-health-card">
                  <div className="og-bdash__card-head">
                    <div>
                      <h2 className="og-bdash__card-title">
                        <Layers size={14} className="og-bdash__inline-icon" aria-hidden /> Cache Health
                      </h2>
                      <span className="og-bdash__card-note">
                        Input-token cache hit rate &amp; composition ({BUCKET_LABELS[dashboard.resolvedBucket]} buckets)
                      </span>
                    </div>
                    <div className="og-bdash__badge-row">
                      <span className="og-bdash__badge og-bdash__badge--info" data-testid="cache-health-hit-rate">
                        Hit rate: {formatCacheHitRate(kpis.cacheHitRate)}
                      </span>
                      <span className="og-bdash__badge">
                        {kpis.cacheReportedRequestCount} reported
                      </span>
                      {kpis.cacheUnavailableRequestCount > 0 && (
                        <span className="og-bdash__badge" data-testid="cache-health-unavailable-count">
                          {kpis.cacheUnavailableRequestCount} unavailable (N/A)
                        </span>
                      )}
                      {kpis.cacheEstimatedRequestCount > 0 && (
                        <span className="og-bdash__badge og-bdash__badge--warn" data-testid="cache-health-estimated-count">
                          {kpis.cacheEstimatedRequestCount} estimated (N/A)
                        </span>
                      )}
                      {kpis.cacheSavingsUsd !== null && (
                        <span className="og-bdash__badge og-bdash__badge--success" data-testid="cache-health-savings">
                          Saved {formatUsdCost(kpis.cacheSavingsUsd)}
                        </span>
                      )}
                      <DeltaPill delta={comp?.deltas.cacheHitRate} testId="cache-health-delta" />
                    </div>
                  </div>
                  <CacheHealthCharts series={dashboard.timeSeries} resolvedBucket={dashboard.resolvedBucket} />
                </div>

                <div className="og-bdash__card" data-testid="bots-dashboard-cache-anomalies">
                  <div className="og-bdash__card-head">
                    <div>
                      <h2 className="og-bdash__card-title">
                        <AlertTriangle size={14} className="og-bdash__inline-icon" aria-hidden /> Cache Anomalies
                      </h2>
                      <span className="og-bdash__card-note">
                        Sharp hit-rate drops on stable-prefix requests &amp; sustained degradation
                      </span>
                    </div>
                    <span
                      className={cx(
                        'og-bdash__badge',
                        dashboard.cacheAnomalies.length > 0 ? 'og-bdash__badge--danger' : 'og-bdash__badge--success',
                      )}
                      data-testid="cache-anomalies-count"
                    >
                      {dashboard.cacheAnomalies.length} flagged
                    </span>
                  </div>
                  {dashboard.cacheAnomalies.length === 0 ? (
                    <div className="og-bdash__empty-inline" data-testid="cache-anomalies-empty">
                      No cache anomalies detected in this range.
                    </div>
                  ) : (
                    <div className="og-bdash__table-wrap og-bdash__anomalies-wrap">
                      <table className="og-bdash__table" data-testid="bots-dashboard-cache-anomalies-table">
                        <thead>
                          <tr>
                            <th>Bot / Model</th>
                            <th>Hit rate</th>
                            <th>Elapsed</th>
                            <th>Diagnosis</th>
                            <th className="og-bdash__num">Inspect</th>
                          </tr>
                        </thead>
                        <tbody>
                          {dashboard.cacheAnomalies.map((anom) => (
                            <tr
                              key={anom.exchangeId}
                              data-testid="cache-anomaly-row"
                              data-exchange-id={anom.exchangeId}
                              data-diagnosis={anom.cacheDiagnosis ?? ''}
                            >
                              <td>
                                <div className="og-bdash__cell-stack">
                                  <strong>{anom.botName}</strong>
                                  <span className="og-bdash__card-note mono">
                                    {anom.provider ? `${anom.provider}/` : ''}
                                    {anom.model ?? 'unknown'} · {anom.source}
                                  </span>
                                </div>
                              </td>
                              <td className="mono">
                                {anom.previousCacheHitRate !== null
                                  ? `${formatCacheHitRate(anom.previousCacheHitRate)} → ${formatCacheHitRate(anom.cacheHitRate)}`
                                  : formatCacheHitRate(anom.cacheHitRate)}
                              </td>
                              <td className="mono" title={fullDateTime(anom.createdAt)}>
                                {formatElapsedSincePrevious(anom.elapsedSincePreviousMs)}
                              </td>
                              <td>
                                <span className="og-bdash__badge og-bdash__badge--danger">
                                  {formatCacheDiagnosisLabel(anom.cacheDiagnosis)}
                                </span>
                              </td>
                              <td className="og-bdash__num">
                                <button
                                  type="button"
                                  className="og-bdash__link-btn"
                                  data-testid="cache-anomaly-inspect"
                                  onClick={() =>
                                    inspectExchange(anom.botId, anom.exchangeId, {
                                      initialTab: 'cache',
                                      allowMetricsOnly: true,
                                    })
                                  }
                                >
                                  <ExternalLink size={12} aria-hidden />
                                  {anom.hasRetainedExchange ? 'Inspect' : 'Metrics'}
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </section>

              <section className="og-bdash__grid-2">
                <div className="og-bdash__card">
                  <div className="og-bdash__card-head">
                    <div>
                      <h2 className="og-bdash__card-title">Usage &amp; Cost Over Time</h2>
                      <span className="og-bdash__card-note">
                        Bucket: {BUCKET_LABELS[dashboard.resolvedBucket]} · Direct exchange totals (no double counting)
                      </span>
                    </div>
                    <div className="og-bdash__presets">
                      <button
                        type="button"
                        className={cx('og-bdash__chip', seriesMetric === 'tokens' && 'og-bdash__chip--active')}
                        onClick={() => setSeriesMetric('tokens')}
                        data-testid="bots-dashboard-metric-tokens"
                      >
                        Tokens
                      </button>
                      <button
                        type="button"
                        className={cx('og-bdash__chip', seriesMetric === 'cost' && 'og-bdash__chip--active')}
                        onClick={() => setSeriesMetric('cost')}
                        data-testid="bots-dashboard-metric-cost"
                      >
                        Cost
                      </button>
                      <select
                        className="og-bdash__select"
                        aria-label="Group time series by"
                        value={groupBy}
                        onChange={(e) => setGroupBy(e.target.value as BotMetricsSeriesGroupBy)}
                        data-testid="bots-dashboard-group-by"
                      >
                        {BOT_METRICS_GROUP_BY_OPTIONS.map((g) => (
                          <option key={g} value={g}>
                            By {GROUP_BY_LABELS[g]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <StackedSeriesChart
                    series={dashboard.timeSeries}
                    resolvedBucket={dashboard.resolvedBucket}
                    metric={seriesMetric}
                  />
                </div>

                <div className="og-bdash__card">
                  <div className="og-bdash__card-head">
                    <div>
                      <h2 className="og-bdash__card-title">Direct vs Delegated Share &amp; Causation</h2>
                      <span className="og-bdash__card-note">
                        Root turns (depth 0) + delegated turns (depth 1+) partition 100% of direct usage
                      </span>
                    </div>
                  </div>
                  <DirectDelegatedShareBar
                    directValue={kpis.directRootTokens}
                    delegatedValue={kpis.delegatedTokens}
                    label="Direct root versus delegated token share"
                  />
                  <div className="og-bdash__legend" data-testid="bots-dashboard-share-legend">
                    <span className="og-bdash__legend-item" data-testid="share-legend-root">
                      <span className="og-bdash__legend-swatch og-bdash__seg-0" aria-hidden />
                      Root (depth 0): {formatTokenCount(kpis.directRootTokens)} tok ·{' '}
                      {formatUsdCost(kpis.directRootCostUsd, {
                        hasUnknown: kpis.directRootUnknownCostCount > 0,
                        unknownCount: kpis.directRootUnknownCostCount,
                        totalCount: kpis.directRootRequestCount,
                      })}
                    </span>
                    <span className="og-bdash__legend-item" data-testid="share-legend-delegated">
                      <span className="og-bdash__legend-swatch og-bdash__seg-2" aria-hidden />
                      Delegated (depth 1+): {formatTokenCount(kpis.delegatedTokens)} tok ·{' '}
                      {formatUsdCost(kpis.delegatedCostUsd, {
                        hasUnknown: kpis.delegatedUnknownCostCount > 0,
                        unknownCount: kpis.delegatedUnknownCostCount,
                        totalCount: kpis.delegatedRequestCount,
                      })}
                    </span>
                  </div>

                  <div className="og-bdash__table-wrap">
                    <table className="og-bdash__table" data-testid="bots-dashboard-cause-table">
                      <thead>
                        <tr>
                          <th>Cause</th>
                          <th className="og-bdash__num">Turns</th>
                          <th className="og-bdash__num">Reqs</th>
                          <th className="og-bdash__num">Tokens</th>
                          <th className="og-bdash__num">Cost</th>
                          <th className="og-bdash__num">Avg depth</th>
                        </tr>
                      </thead>
                      <tbody>
                        {dashboard.causeBreakdown.map((row) => (
                          <tr key={row.causeKind} data-cause-kind={row.causeKind}>
                            <td>{formatCauseKindLabel(row.causeKind)}</td>
                            <td className="og-bdash__num">{row.turnCount}</td>
                            <td className="og-bdash__num">{row.requestCount}</td>
                            <td className="og-bdash__num">{formatTokenCount(row.totalTokens)}</td>
                            <td className="og-bdash__num">
                              {formatUsdCost(row.knownCostUsd, {
                                hasUnknown: row.unknownCostCount > 0,
                                unknownCount: row.unknownCostCount,
                                totalCount: row.requestCount,
                              })}
                            </td>
                            <td className="og-bdash__num">{row.avgDelegationDepth.toFixed(1)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </section>

              <section className="og-bdash__grid-2">
                <div className="og-bdash__card">
                  <div className="og-bdash__card-head">
                    <h2 className="og-bdash__card-title">Bot Efficiency Leaderboard</h2>
                    <span className="og-bdash__card-note">
                      Direct = bot&apos;s own calls · Inclusive = direct + downstream delegations
                    </span>
                  </div>
                  <div className="og-bdash__table-wrap">
                    <table className="og-bdash__table" data-testid="bots-dashboard-bot-leaderboard">
                      <thead>
                        <tr>
                          <th>Bot</th>
                          <th className="og-bdash__num">Reqs</th>
                          <th className="og-bdash__num">Direct tok</th>
                          <th className="og-bdash__num">Direct cost</th>
                          <th className="og-bdash__num">Delegated tok</th>
                          <th className="og-bdash__num">Inclusive tok</th>
                          <th className="og-bdash__num">Inclusive cost</th>
                          <th className="og-bdash__num">Cache</th>
                          <th className="og-bdash__num">Err</th>
                        </tr>
                      </thead>
                      <tbody>
                        {dashboard.botLeaderboard.map((row) => (
                          <tr key={row.botId} data-bot-id={row.botId}>
                            <td>{row.botName}</td>
                            <td className="og-bdash__num">{row.requestCount}</td>
                            <td className="og-bdash__num">{formatTokenCount(row.directTokens)}</td>
                            <td className="og-bdash__num">
                              {formatUsdCost(row.directKnownCostUsd, {
                                hasUnknown: row.directUnknownCostCount > 0,
                                unknownCount: row.directUnknownCostCount,
                                totalCount: row.requestCount,
                              })}
                            </td>
                            <td className="og-bdash__num">{formatTokenCount(row.delegatedTokens)}</td>
                            <td className="og-bdash__num">{formatTokenCount(row.inclusiveTokens)}</td>
                            <td className="og-bdash__num">
                              {formatUsdCost(row.inclusiveKnownCostUsd, {
                                hasUnknown: row.inclusiveUnknownCostCount > 0,
                                unknownCount: row.inclusiveUnknownCostCount,
                                totalCount: row.inclusiveRequestCount,
                              })}
                            </td>
                            <td className="og-bdash__num">{formatCacheHitRate(row.cacheHitRate)}</td>
                            <td className="og-bdash__num">{formatMetricPercent(row.errorRate)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="og-bdash__card">
                  <div className="og-bdash__card-head">
                    <h2 className="og-bdash__card-title">Model Efficiency &amp; Delegation Edges</h2>
                  </div>
                  <div className="og-bdash__table-wrap">
                    <table className="og-bdash__table" data-testid="bots-dashboard-model-leaderboard">
                      <thead>
                        <tr>
                          <th>Provider / Model</th>
                          <th className="og-bdash__num">Reqs</th>
                          <th className="og-bdash__num">Tokens</th>
                          <th className="og-bdash__num">Cost</th>
                          <th className="og-bdash__num">Cache</th>
                          <th className="og-bdash__num">Avg ms</th>
                          <th className="og-bdash__num">Err</th>
                        </tr>
                      </thead>
                      <tbody>
                        {dashboard.modelLeaderboard.map((row) => (
                          <tr key={`${row.provider}/${row.model}/${row.api}`}>
                            <td>
                              {row.provider}/{row.model}
                            </td>
                            <td className="og-bdash__num">{row.requestCount}</td>
                            <td className="og-bdash__num">{formatTokenCount(row.totalTokens)}</td>
                            <td className="og-bdash__num">
                              {formatUsdCost(row.knownCostUsd, {
                                hasUnknown: row.unknownCostCount > 0,
                                unknownCount: row.unknownCostCount,
                                totalCount: row.requestCount,
                              })}
                            </td>
                            <td className="og-bdash__num" data-testid="model-leaderboard-cache">
                              {formatCacheHitRate(row.cacheHitRate)}
                            </td>
                            <td className="og-bdash__num">{formatMetricLatency(row.avgLatencyMs)}</td>
                            <td className="og-bdash__num">{formatMetricPercent(row.errorRate)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <h3 className="og-bdash__card-title">Parent → Child Bot Edges</h3>
                  {dashboard.edges.length === 0 ? (
                    <div className="og-bdash__empty-inline">No delegated bot-to-bot or wake edges in this range.</div>
                  ) : (
                    <div className="og-bdash__table-wrap">
                      <table className="og-bdash__table" data-testid="bots-dashboard-edges-table">
                        <thead>
                          <tr>
                            <th>Edge</th>
                            <th>Cause</th>
                            <th className="og-bdash__num">Turns</th>
                            <th className="og-bdash__num">Tokens</th>
                            <th className="og-bdash__num">Cost</th>
                          </tr>
                        </thead>
                        <tbody>
                          {dashboard.edges.map((edge) => (
                            <tr key={`${edge.parentBotId}->${edge.childBotId}:${edge.causeKind}`}>
                              <td>
                                {edge.parentBotName} → {edge.childBotName}
                              </td>
                              <td>{formatCauseKindLabel(edge.causeKind)}</td>
                              <td className="og-bdash__num">{edge.turnCount}</td>
                              <td className="og-bdash__num">{formatTokenCount(edge.totalTokens)}</td>
                              <td className="og-bdash__num">
                                {formatUsdCost(edge.knownCostUsd, {
                                  hasUnknown: edge.unknownCostCount > 0,
                                  unknownCount: edge.unknownCostCount,
                                  totalCount: edge.requestCount,
                                })}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </section>

              <section className="og-bdash__card" aria-label="Causation explorer" data-testid="bots-dashboard-causation-explorer">
                <div className="og-bdash__card-head">
                  <div>
                    <h2 className="og-bdash__card-title">Causation Explorer</h2>
                    <span className="og-bdash__card-note">
                      Inspect root traces and delegated turn trees with direct vs inclusive tokens and cost
                    </span>
                  </div>
                  <span className="og-bdash__card-note mono">
                    {tracesResult?.total ?? 0} root {(tracesResult?.total ?? 0) === 1 ? 'trace' : 'traces'}
                  </span>
                </div>

                {!tracesResult || tracesResult.traces.length === 0 ? (
                  <div className="og-bdash__empty-inline">No traces match the current filters.</div>
                ) : (
                  <div className="og-bdash__explorer">
                    <div className="og-bdash__trace-list" role="listbox" aria-label="Root traces">
                      {tracesResult.traces.map((tr) => {
                        const selected = tr.traceId === selectedTraceId
                        return (
                          <button
                            key={tr.traceId}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            className={cx('og-bdash__trace-item', selected && 'og-bdash__trace-item--selected')}
                            onClick={() => setSelectedTraceId(tr.traceId)}
                            data-testid="bots-dashboard-trace-row"
                            data-trace-id={tr.traceId}
                          >
                            <div className="og-bdash__trace-item-top">
                              <span className="og-bdash__trace-bot">{tr.rootBotName}</span>
                              <span className="og-bdash__badge og-bdash__badge--info">
                                {formatTriggerKindLabel(tr.triggerKind)}
                              </span>
                            </div>
                            <div className="og-bdash__trace-meta">
                              <span>{tr.turnCount} {tr.turnCount === 1 ? 'turn' : 'turns'}</span>
                              <span>depth {tr.maxDepth}</span>
                              <span>
                                Direct {formatTokenCount(tr.directRootTokens)} · Incl{' '}
                                {formatTokenCount(tr.inclusiveTokens)} tok
                              </span>
                            </div>
                            <div className="og-bdash__trace-meta">
                              <span>
                                Incl cost:{' '}
                                {formatUsdCost(tr.inclusiveKnownCostUsd, {
                                  hasUnknown: tr.unknownCostCount > 0,
                                  unknownCount: tr.unknownCostCount,
                                  totalCount: tr.exchangeCount,
                                })}
                              </span>
                              <span>{relativeTime(tr.startedAt)}</span>
                            </div>
                          </button>
                        )
                      })}
                    </div>

                    <div className="og-bdash__trace-detail" data-testid="bots-dashboard-trace-detail">
                      {!traceDetail ? (
                        <div className="og-bdash__empty-inline">Select a root trace to inspect its causation tree.</div>
                      ) : (
                        <>
                          <div className="og-bdash__tree-head">
                            <div>
                              <strong>Trace {traceDetail.trace.traceId.slice(0, 13)}…</strong>
                              <span className="og-bdash__card-note">
                                {' '}
                                · Root: {traceDetail.trace.rootBotName} ({formatCauseKindLabel(traceDetail.trace.rootCauseKind)})
                              </span>
                            </div>
                            <div className="og-bdash__turn-metrics">
                              <span data-testid="trace-detail-direct">
                                Root direct: {formatTokenCount(traceDetail.trace.directRootTokens)} tok /{' '}
                                {formatUsdCost(traceDetail.trace.directRootKnownCostUsd, {
                                  hasUnknown: traceDetail.roots.some((r) => r.directUnknownCostCount > 0),
                                  unknownCount: traceDetail.roots.reduce((s, r) => s + r.directUnknownCostCount, 0),
                                  totalCount: traceDetail.roots.reduce((s, r) => s + r.exchangeCount, 0),
                                })}
                              </span>
                              <span data-testid="trace-detail-inclusive">
                                Trace inclusive: {formatTokenCount(traceDetail.trace.inclusiveTokens)} tok /{' '}
                                {formatUsdCost(traceDetail.trace.inclusiveKnownCostUsd, {
                                  hasUnknown: traceDetail.trace.unknownCostCount > 0,
                                  unknownCount: traceDetail.trace.unknownCostCount,
                                  totalCount: traceDetail.trace.exchangeCount,
                                })}
                              </span>
                            </div>
                          </div>

                          <div className="og-bdash__turn-list">
                            {traceDetail.roots.map((root) => (
                              <TurnTreeNode
                                key={root.turnId}
                                node={root}
                                collapsed={collapsedTurns}
                                onToggleCollapse={toggleTurnCollapse}
                                onOpenBotActivity={openBotActivity}
                                onInspectExchange={inspectExchange}
                              />
                            ))}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </section>
            </div>
          )
        )}
      </div>
    </div>
  )
}
