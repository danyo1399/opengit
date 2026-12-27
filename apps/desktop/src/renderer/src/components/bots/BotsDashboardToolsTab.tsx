/**
 * Tools analytics tab for the Bots Dashboard (Issue #162).
 *
 * Displays per-tool invocation counts, outcomes, latency, stacked time series,
 * period comparisons, and unused-tool exploration (distinguishing offered-but-
 * never-called, offered-not-called-in-range, not-offered-in-period, and
 * all-time never-called tools). Strictly CSP-safe (zero inline styles).
 */
import { useMemo, useState } from 'react'
import { Activity, ExternalLink } from 'lucide-react'
import {
  BOT_TOOL_SERIES_GROUP_BY_OPTIONS,
  formatMetricLatency,
  formatMetricPercent,
  formatToolCategoryLabel,
  formatToolStatusLabel,
  type BotMetricsDelta,
  type BotToolSeriesGroupBy,
  type BotToolsMetricsDashboardData,
  type BotToolsMetricsToolRow,
  type BotToolsTimeSeriesBucket,
} from '@shared/botMetrics'
import { Button } from '@renderer/ui/Button'
import { EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { fullDateTime, relativeTime } from '@renderer/util/format'

const TOOL_GROUP_BY_LABELS: Readonly<Record<BotToolSeriesGroupBy, string>> = {
  tool: 'Tool',
  category: 'Category',
  bot: 'Bot',
  outcome: 'Outcome',
}

const BUCKET_LABELS: Readonly<Record<string, string>> = {
  hour: 'Hour',
  day: 'Day',
  week: 'Week',
  month: 'Month',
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

function ToolsDeltaPill({ delta, testId }: { delta: BotMetricsDelta | undefined; testId?: string }) {
  if (!delta || delta.absolute === null) return null
  const sign = delta.absolute > 0 ? '+' : ''
  const pct =
    delta.percent !== null && Number.isFinite(delta.percent)
      ? `${sign}${(delta.percent * 100).toFixed(1).replace(/\.0$/, '')}%`
      : delta.absolute === 0
        ? '0%'
        : 'new'
  const toneClass =
    delta.absolute > 0 ? 'og-bdash__delta--up' : delta.absolute < 0 ? 'og-bdash__delta--down' : ''
  return (
    <span className={cx('og-bdash__delta', toneClass)} data-testid={testId}>
      {pct} vs prior
    </span>
  )
}

function ToolsStackedChart({
  series,
  resolvedBucket,
  groupBy,
}: {
  series: readonly BotToolsTimeSeriesBucket[]
  resolvedBucket: string
  groupBy: BotToolSeriesGroupBy
}) {
  const legendKeys = useMemo(() => {
    const totals = new Map<string, { key: string; label: string; value: number }>()
    for (const bucket of series) {
      for (const seg of bucket.segments) {
        const label =
          groupBy === 'category'
            ? formatToolCategoryLabel(seg.label)
            : groupBy === 'outcome'
              ? formatToolStatusLabel(seg.label)
              : seg.label
        const prev = totals.get(seg.key)
        if (prev) prev.value += seg.callCount
        else totals.set(seg.key, { key: seg.key, label, value: seg.callCount })
      }
    }
    return [...totals.values()]
      .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label))
      .slice(0, 8)
  }, [series, groupBy])

  const colorIndexByKey = useMemo(() => {
    const map = new Map<string, number>()
    legendKeys.forEach((item, idx) => map.set(item.key, idx % 8))
    return map
  }, [legendKeys])

  if (series.length === 0) {
    return <div className="og-bdash__empty-inline">No tool call activity in the selected range.</div>
  }

  const width = 640
  const height = 180
  const padLeft = 48
  const padRight = 12
  const padTop = 12
  const padBottom = 26
  const plotW = width - padLeft - padRight
  const plotH = height - padTop - padBottom

  const maxVal = Math.max(1, ...series.map((b) => b.callCount))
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
        aria-label="Tool calls over time stacked chart"
        data-testid="bots-dashboard-tools-series-chart"
      >
        {yTicks.map((ratio) => {
          const y = padTop + plotH * (1 - ratio)
          const label = String(Math.round(maxVal * ratio))
          return (
            <g key={ratio}>
              <line x1={padLeft} x2={width - padRight} y1={y} y2={y} className="og-bdash__chart-grid-line" />
              <text x={padLeft - 6} y={y + 3} textAnchor="end" className="og-bdash__chart-axis-text">
                {label}
              </text>
            </g>
          )
        })}

        {series.map((bucket, idx) => {
          const x = padLeft + idx * slotW + (slotW - barW) / 2
          let cursorY = padTop + plotH
          const orderedSegs = bucket.segments.filter((seg) => seg.callCount > 0)
          const tickLabel = formatBucketTick(bucket.bucketStart, resolvedBucket)
          return (
            <g key={bucket.bucketStart}>
              {orderedSegs.map((seg) => {
                const segH = Math.max(1, (seg.callCount / maxVal) * plotH)
                cursorY -= segH
                const colorIdx = colorIndexByKey.get(seg.key) ?? 7
                const segLabel =
                  groupBy === 'category'
                    ? formatToolCategoryLabel(seg.label)
                    : groupBy === 'outcome'
                      ? formatToolStatusLabel(seg.label)
                      : seg.label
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
                    <title>{`${tickLabel} · ${segLabel}: ${seg.callCount} calls (${seg.okCount} ok, ${seg.errorCount} err, ${seg.deniedCount} denied, ${seg.blockedCount} blocked, ${seg.abortedCount} aborted)`}</title>
                  </rect>
                )
              })}
              {idx % xStep === 0 && (
                <text x={x + barW / 2} y={height - 6} textAnchor="middle" className="og-bdash__chart-axis-text">
                  {tickLabel}
                </text>
              )}
            </g>
          )
        })}
      </svg>

      {legendKeys.length > 0 && (
        <div className="og-bdash__legend" data-testid="bots-dashboard-tools-series-legend">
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

function ToolStatusBadges({ row }: { row: BotToolsMetricsToolRow }) {
  return (
    <div className="og-bdash__badge-row">
      {row.offeredNeverCalled && (
        <span className="og-bdash__badge og-bdash__badge--warn" data-testid="tool-badge-offered-never-called">
          Offered · never called
        </span>
      )}
      {!row.offeredNeverCalled && row.notCalledInRange && !row.notOfferedInRange && (
        <span className="og-bdash__badge og-bdash__badge--info" data-testid="tool-badge-not-called-in-range">
          Not called in range
        </span>
      )}
      {row.notOfferedInRange && (
        <span className="og-bdash__badge" data-testid="tool-badge-not-offered">
          Not offered in period
        </span>
      )}
      {row.neverCalledAllTime && row.notOfferedInRange && (
        <span className="og-bdash__badge og-bdash__badge--warn" data-testid="tool-badge-never-called-all-time">
          Never called
        </span>
      )}
    </div>
  )
}

export interface BotsDashboardToolsTabProps {
  data: BotToolsMetricsDashboardData | null
  loading: boolean
  groupBy: BotToolSeriesGroupBy
  categoryFilter: string
  onGroupByChange: (next: BotToolSeriesGroupBy) => void
  onCategoryFilterChange: (next: string) => void
  onResetFilters: () => void
  onOpenBotActivity: (botId: string) => void
  onInspectExchange: (botId: string, exchangeId: string) => void
}

type TableScope = 'all' | 'called' | 'offered_unused' | 'not_offered'

export function BotsDashboardToolsTab({
  data,
  loading,
  groupBy,
  categoryFilter,
  onGroupByChange,
  onCategoryFilterChange,
  onResetFilters,
  onOpenBotActivity,
  onInspectExchange,
}: BotsDashboardToolsTabProps) {
  const [tableScope, setTableScope] = useState<TableScope>('all')

  const visibleRows = useMemo(() => {
    if (!data) return []
    switch (tableScope) {
      case 'called':
        return data.tools.filter((r) => r.calls > 0)
      case 'offered_unused':
        return data.unused.offeredNotCalledInRange
      case 'not_offered':
        return data.unused.notOfferedInRange
      default:
        return data.tools
    }
  }, [data, tableScope])

  if (loading && !data) {
    return <EmptyState title="Loading tool usage analytics…" />
  }

  if (!data || data.degraded) {
    return null
  }

  const { kpis, comparison: comp, unused } = data
  const hasAnyToolData = kpis.totalCalls > 0 || kpis.distinctToolsOffered > 0 || data.tools.length > 0

  if (!hasAnyToolData) {
    return (
      <EmptyState
        title="No tool usage metrics recorded for this range"
        actions={
          <Button size="sm" variant="default" onClick={onResetFilters}>
            Reset filters
          </Button>
        }
      >
        Run a bot turn that invokes tools or adjust the date range and filters to analyze tool usage, outcomes, and unused offered tools.
      </EmptyState>
    )
  }

  return (
    <div className="og-bdash__tab-stack" data-testid="bots-dashboard-tools-panel">
      <section className="og-bdash__kpi-grid" aria-label="Tool usage summary" data-testid="bots-dashboard-tools-kpis">
        <article className="og-bdash__kpi-card" data-testid="kpi-tools-total-calls">
          <div className="og-bdash__kpi-head">
            <span className="og-bdash__kpi-label">Total Tool Calls</span>
            <ToolsDeltaPill delta={comp?.deltas.totalCalls} testId="kpi-tools-calls-delta" />
          </div>
          <div className="og-bdash__kpi-value" data-testid="kpi-tools-total-calls-value">
            {kpis.totalCalls}
          </div>
          <div className="og-bdash__kpi-sub">
            <span>OK {kpis.okCount}</span>
            <span>Err {kpis.errorCount}</span>
            <span>Denied {kpis.deniedCount}</span>
            <span>Blocked {kpis.blockedCount}</span>
            <span>Aborted {kpis.abortedCount}</span>
          </div>
        </article>

        <article className="og-bdash__kpi-card" data-testid="kpi-tools-distinct-used">
          <div className="og-bdash__kpi-head">
            <span className="og-bdash__kpi-label">Distinct Tools Used</span>
            <ToolsDeltaPill delta={comp?.deltas.distinctToolsUsed} />
          </div>
          <div className="og-bdash__kpi-value" data-testid="kpi-tools-distinct-used-value">
            {kpis.distinctToolsUsed}
          </div>
          <div className="og-bdash__kpi-sub">
            <span>{kpis.distinctToolsOffered} offered in range</span>
            <span>{kpis.notOfferedCount} not offered</span>
          </div>
        </article>

        <article className="og-bdash__kpi-card" data-testid="kpi-tools-calls-per-turn">
          <div className="og-bdash__kpi-head">
            <span className="og-bdash__kpi-label">Calls / Turn</span>
            <ToolsDeltaPill delta={comp?.deltas.callsPerTurn} />
          </div>
          <div className="og-bdash__kpi-value" data-testid="kpi-tools-calls-per-turn-value">
            {kpis.callsPerTurn !== null ? kpis.callsPerTurn.toFixed(2) : '—'}
          </div>
          <div className="og-bdash__kpi-sub">
            <span>{kpis.turnCount} turns in range</span>
          </div>
        </article>

        <article className="og-bdash__kpi-card" data-testid="kpi-tools-error-denied-rate">
          <div className="og-bdash__kpi-head">
            <span className="og-bdash__kpi-label">Error + Denied Rate</span>
            <ToolsDeltaPill delta={comp?.deltas.errorDeniedRate} />
          </div>
          <div className="og-bdash__kpi-value" data-testid="kpi-tools-error-denied-rate-value">
            {formatMetricPercent(kpis.errorDeniedRate)}
          </div>
          <div className="og-bdash__kpi-sub">
            <span>Err {formatMetricPercent(kpis.errorRate)}</span>
            <span>Denied {formatMetricPercent(kpis.deniedRate)}</span>
            <span>Blocked {kpis.blockedCount}</span>
          </div>
        </article>

        <article className="og-bdash__kpi-card" data-testid="kpi-tools-duration">
          <div className="og-bdash__kpi-head">
            <span className="og-bdash__kpi-label">Avg / p95 Duration</span>
            <ToolsDeltaPill delta={comp?.deltas.avgDurationMs} />
          </div>
          <div className="og-bdash__kpi-value" data-testid="kpi-tools-duration-value">
            {formatMetricLatency(kpis.avgDurationMs)} · p95 {formatMetricLatency(kpis.p95DurationMs)}
          </div>
          <div className="og-bdash__kpi-sub">
            <span>Per-call execution duration</span>
          </div>
        </article>

        <article className="og-bdash__kpi-card" data-testid="kpi-tools-offered-never-called">
          <div className="og-bdash__kpi-head">
            <span className="og-bdash__kpi-label">Offered, Never Called</span>
            <ToolsDeltaPill delta={comp?.deltas.offeredNeverCalledCount} />
          </div>
          <div className="og-bdash__kpi-value" data-testid="kpi-tools-offered-never-called-value">
            {kpis.offeredNeverCalledCount}
          </div>
          <div className="og-bdash__kpi-sub">
            <span>{kpis.offeredNotCalledInRangeCount} offered unused in range</span>
            <span>{kpis.allTimeNeverCalledCount} never called all-time</span>
          </div>
        </article>
      </section>

      <section className="og-bdash__card">
        <div className="og-bdash__card-head">
          <div>
            <h2 className="og-bdash__card-title">Tool Calls Over Time</h2>
            <span className="og-bdash__card-note">
              Bucket: {BUCKET_LABELS[data.resolvedBucket] ?? data.resolvedBucket} · Structured metadata only (no args or outputs)
            </span>
          </div>
          <div className="og-bdash__presets">
            <label className="og-bdash__field">
              Category
              <select
                className="og-bdash__select"
                value={categoryFilter}
                onChange={(e) => onCategoryFilterChange(e.target.value)}
                data-testid="bots-dashboard-tools-category-filter"
              >
                <option value="">All categories</option>
                {data.categories.map((cat) => (
                  <option key={cat} value={cat}>
                    {formatToolCategoryLabel(cat)}
                  </option>
                ))}
              </select>
            </label>
            <select
              className="og-bdash__select"
              aria-label="Group tool calls over time by"
              value={groupBy}
              onChange={(e) => onGroupByChange(e.target.value as BotToolSeriesGroupBy)}
              data-testid="bots-dashboard-tools-group-by"
            >
              {BOT_TOOL_SERIES_GROUP_BY_OPTIONS.map((g) => (
                <option key={g} value={g}>
                  By {TOOL_GROUP_BY_LABELS[g]}
                </option>
              ))}
            </select>
          </div>
        </div>
        <ToolsStackedChart series={data.timeSeries} resolvedBucket={data.resolvedBucket} groupBy={groupBy} />
      </section>

      <section className="og-bdash__card" aria-label="Per-tool usage breakdown">
        <div className="og-bdash__card-head">
          <div>
            <h2 className="og-bdash__card-title">Per-Tool Breakdown</h2>
            <span className="og-bdash__card-note">
              {visibleRows.length} {visibleRows.length === 1 ? 'tool' : 'tools'} shown
            </span>
          </div>
          <div className="og-bdash__presets" role="group" aria-label="Filter tool table rows">
            {(
              [
                ['all', `All (${data.tools.length})`],
                ['called', `Called (${data.tools.filter((r) => r.calls > 0).length})`],
                ['offered_unused', `Offered, unused (${unused.offeredNotCalledInRange.length})`],
                ['not_offered', `Not offered (${unused.notOfferedInRange.length})`],
              ] as const
            ).map(([scope, label]) => (
              <button
                key={scope}
                type="button"
                className={cx('og-bdash__chip', tableScope === scope && 'og-bdash__chip--active')}
                onClick={() => setTableScope(scope)}
                data-testid={`bots-dashboard-tools-scope-${scope}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {visibleRows.length === 0 ? (
          <div className="og-bdash__empty-inline">No tools match this view filter.</div>
        ) : (
          <div className="og-bdash__table-wrap">
            <table className="og-bdash__table" data-testid="bots-dashboard-tools-table">
              <thead>
                <tr>
                  <th>Tool</th>
                  <th>Category / Source</th>
                  <th className="og-bdash__num">Calls</th>
                  <th className="og-bdash__num">OK</th>
                  <th className="og-bdash__num">Err</th>
                  <th className="og-bdash__num">Denied</th>
                  <th className="og-bdash__num">Blocked</th>
                  <th className="og-bdash__num">Aborted</th>
                  <th className="og-bdash__num">Err rate</th>
                  <th className="og-bdash__num">Avg / p95</th>
                  <th className="og-bdash__num">Bots</th>
                  <th className="og-bdash__num">Offered turns</th>
                  <th>Last called</th>
                  <th>Availability</th>
                  <th>Drill-down</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => (
                  <tr key={row.toolName} data-tool-name={row.toolName} data-testid="bots-dashboard-tool-row">
                    <td>
                      <div className="og-bdash__cell-stack">
                        <span className="mono">{row.displayName}</span>
                        {row.mcpServer && (
                          <span className="og-bdash__badge og-bdash__badge--ai">MCP · {row.mcpServer}</span>
                        )}
                      </div>
                    </td>
                    <td>
                      <div className="og-bdash__badge-row">
                        <span className="og-bdash__badge">{formatToolCategoryLabel(row.category)}</span>
                        <span className="og-bdash__badge">{row.source}</span>
                        {row.mutating !== null && (
                          <span className="og-bdash__badge">{row.mutating ? 'mutating' : 'read-only'}</span>
                        )}
                      </div>
                    </td>
                    <td className="og-bdash__num">{row.calls}</td>
                    <td className="og-bdash__num">{row.okCount}</td>
                    <td className="og-bdash__num">{row.errorCount}</td>
                    <td className="og-bdash__num">{row.deniedCount}</td>
                    <td className="og-bdash__num">{row.blockedCount}</td>
                    <td className="og-bdash__num">{row.abortedCount}</td>
                    <td className="og-bdash__num">{formatMetricPercent(row.errorRate)}</td>
                    <td className="og-bdash__num">
                      {formatMetricLatency(row.avgDurationMs)} / {formatMetricLatency(row.p95DurationMs)}
                    </td>
                    <td className="og-bdash__num">{row.uniqueBots}</td>
                    <td className="og-bdash__num">{row.offeredTurns}</td>
                    <td title={row.lastCalledAt ? fullDateTime(row.lastCalledAt) : row.allTimeLastCalledAt ? `All-time: ${fullDateTime(row.allTimeLastCalledAt)}` : ''}>
                      {row.lastCalledAt
                        ? relativeTime(row.lastCalledAt)
                        : row.allTimeLastCalledAt
                          ? `Prior (${relativeTime(row.allTimeLastCalledAt)})`
                          : 'Never'}
                    </td>
                    <td>
                      <ToolStatusBadges row={row} />
                    </td>
                    <td>
                      <div className="og-bdash__turn-actions">
                        {row.latestBotId && (
                          <button
                            type="button"
                            className="og-bdash__link-btn"
                            onClick={() => onOpenBotActivity(row.latestBotId!)}
                            data-testid="tool-drilldown-activity"
                          >
                            <Activity size={11} aria-hidden />
                            Activity
                          </button>
                        )}
                        {row.latestBotId && row.latestRetainedExchangeId && (
                          <button
                            type="button"
                            className="og-bdash__link-btn"
                            onClick={() => onInspectExchange(row.latestBotId!, row.latestRetainedExchangeId!)}
                            data-testid="tool-drilldown-exchange"
                          >
                            <ExternalLink size={11} aria-hidden />
                            Exchange
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="og-bdash__grid-2" aria-label="Unused tool exploration" data-testid="bots-dashboard-unused-tools">
        <div className="og-bdash__card" data-testid="bots-dashboard-unused-offered">
          <div className="og-bdash__card-head">
            <div>
              <h2 className="og-bdash__card-title">Offered in Range, Zero Calls</h2>
              <span className="og-bdash__card-note">
                Tools offered to the model during turns in this range that were never called in range (separated by all-time history)
              </span>
            </div>
            <span className="og-bdash__card-note mono">
              {unused.offeredNotCalledInRange.length} total · {unused.offeredNeverCalledAllTime.length} never called all-time
            </span>
          </div>
          {unused.offeredNotCalledInRange.length === 0 ? (
            <div className="og-bdash__empty-inline">Every offered tool in this range was called at least once.</div>
          ) : (
            <div className="og-bdash__table-wrap">
              <table className="og-bdash__table">
                <thead>
                  <tr>
                    <th>Tool</th>
                    <th>Category</th>
                    <th className="og-bdash__num">Offered turns</th>
                    <th>History status</th>
                  </tr>
                </thead>
                <tbody>
                  {unused.offeredNotCalledInRange.map((row) => (
                    <tr key={row.toolName} data-tool-name={row.toolName}>
                      <td className="mono">{row.displayName}</td>
                      <td>{formatToolCategoryLabel(row.category)}</td>
                      <td className="og-bdash__num">{row.offeredTurns}</td>
                      <td>
                        {row.neverCalledAllTime ? (
                          <span className="og-bdash__badge og-bdash__badge--warn">
                            Offered · never called since recording began
                          </span>
                        ) : (
                          <span className="og-bdash__badge og-bdash__badge--info">
                            Not called in range (last called{' '}
                            {row.allTimeLastCalledAt ? relativeTime(row.allTimeLastCalledAt) : 'previously'})
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="og-bdash__card" data-testid="bots-dashboard-unused-not-offered">
          <div className="og-bdash__card-head">
            <div>
              <h2 className="og-bdash__card-title">Not Offered in Period &amp; All-Time Never Called</h2>
              <span className="og-bdash__card-note">
                Unavailable in this range due to read-only mode, OS shell config, bot setup, MCP assignment, or permissions
              </span>
            </div>
            <span className="og-bdash__card-note mono">{unused.notOfferedInRange.length} not offered</span>
          </div>
          {unused.notOfferedInRange.length === 0 ? (
            <div className="og-bdash__empty-inline">All known tools were offered at least once in this period.</div>
          ) : (
            <div className="og-bdash__table-wrap">
              <table className="og-bdash__table">
                <thead>
                  <tr>
                    <th>Tool</th>
                    <th>Category</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {unused.notOfferedInRange.map((row) => (
                    <tr key={row.toolName} data-tool-name={row.toolName}>
                      <td className="mono">{row.displayName}</td>
                      <td>{formatToolCategoryLabel(row.category)}</td>
                      <td>
                        <div className="og-bdash__badge-row">
                          <span className="og-bdash__badge">Not offered in period</span>
                          {row.neverCalledAllTime ? (
                            <span className="og-bdash__badge og-bdash__badge--warn">Never called all-time</span>
                          ) : (
                            <span className="og-bdash__badge og-bdash__badge--info">
                              {row.allTimeCalls} all-time calls
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}
