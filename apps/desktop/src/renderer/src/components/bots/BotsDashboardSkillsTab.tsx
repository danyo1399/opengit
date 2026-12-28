/**
 * Skills analytics tab for the Bots Dashboard (Issue #162).
 *
 * Displays `get_skill` lookups, `list_skills` usage, `run_skill_script` runs
 * and outcomes, saved skills never looked up, deleted/renamed skill history,
 * unresolved (`not_found`) lookup targets, and time-series / period comparisons.
 * Strictly CSP-safe (zero inline styles).
 */
import { useMemo, useState } from 'react'
import {
  BOT_SKILL_SERIES_GROUP_BY_OPTIONS,
  formatMetricLatency,
  formatMetricPercent,
  formatSkillOutcomeLabel,
  type BotMetricsDelta,
  type BotSkillSeriesGroupBy,
  type BotSkillsMetricsDashboardData,
  type BotSkillsTimeSeriesBucket,
} from '@shared/botMetrics'
import { Button } from '@renderer/ui/Button'
import { EmptyState } from '@renderer/ui/Misc'
import { cx } from '@renderer/util/cx'
import { fullDateTime, relativeTime } from '@renderer/util/format'

const SKILL_GROUP_BY_LABELS: Readonly<Record<BotSkillSeriesGroupBy, string>> = {
  skill: 'Skill',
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

function SkillsDeltaPill({ delta, testId }: { delta: BotMetricsDelta | undefined; testId?: string }) {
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

type SkillSeriesMetric = 'total' | 'lookups' | 'scripts'

function SkillsStackedChart({
  series,
  resolvedBucket,
  groupBy,
  metric,
}: {
  series: readonly BotSkillsTimeSeriesBucket[]
  resolvedBucket: string
  groupBy: BotSkillSeriesGroupBy
  metric: SkillSeriesMetric
}) {
  const valueOfSegment = (seg: BotSkillsTimeSeriesBucket['segments'][number]): number =>
    metric === 'lookups' ? seg.lookupCount : metric === 'scripts' ? seg.scriptRunCount : seg.totalCount

  const valueOfBucket = (b: BotSkillsTimeSeriesBucket): number =>
    metric === 'lookups' ? b.lookupCount : metric === 'scripts' ? b.scriptRunCount : b.totalCount

  const legendKeys = useMemo(() => {
    const totals = new Map<string, { key: string; label: string; value: number }>()
    for (const bucket of series) {
      for (const seg of bucket.segments) {
        const val = valueOfSegment(seg)
        if (val <= 0) continue
        const label = groupBy === 'outcome' ? formatSkillOutcomeLabel(seg.label) : seg.label
        const prev = totals.get(seg.key)
        if (prev) prev.value += val
        else totals.set(seg.key, { key: seg.key, label, value: val })
      }
    }
    return [...totals.values()]
      .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label))
      .slice(0, 8)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series, groupBy, metric])

  const colorIndexByKey = useMemo(() => {
    const map = new Map<string, number>()
    legendKeys.forEach((item, idx) => map.set(item.key, idx % 8))
    return map
  }, [legendKeys])

  const activeBuckets = series.filter((b) => valueOfBucket(b) > 0)
  if (activeBuckets.length === 0) {
    return <div className="og-bdash__empty-inline">No skill lookup or script run activity in the selected range.</div>
  }

  const width = 640
  const height = 180
  const padLeft = 48
  const padRight = 12
  const padTop = 12
  const padBottom = 26
  const plotW = width - padLeft - padRight
  const plotH = height - padTop - padBottom

  const maxVal = Math.max(1, ...series.map((b) => valueOfBucket(b)))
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
        aria-label="Skill lookups and script runs over time stacked chart"
        data-testid="bots-dashboard-skills-series-chart"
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
          const orderedSegs = bucket.segments.filter((seg) => valueOfSegment(seg) > 0)
          const tickLabel = formatBucketTick(bucket.bucketStart, resolvedBucket)
          return (
            <g key={bucket.bucketStart}>
              {orderedSegs.map((seg) => {
                const v = valueOfSegment(seg)
                const segH = Math.max(1, (v / maxVal) * plotH)
                cursorY -= segH
                const colorIdx = colorIndexByKey.get(seg.key) ?? 7
                const segLabel = groupBy === 'outcome' ? formatSkillOutcomeLabel(seg.label) : seg.label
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
                    <title>{`${tickLabel} · ${segLabel}: ${seg.lookupCount} lookups, ${seg.scriptRunCount} script runs`}</title>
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
        <div className="og-bdash__legend" data-testid="bots-dashboard-skills-series-legend">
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

export interface BotsDashboardSkillsTabProps {
  data: BotSkillsMetricsDashboardData | null
  loading: boolean
  groupBy: BotSkillSeriesGroupBy
  onGroupByChange: (next: BotSkillSeriesGroupBy) => void
  onResetFilters: () => void
}

export function BotsDashboardSkillsTab({
  data,
  loading,
  groupBy,
  onGroupByChange,
  onResetFilters,
}: BotsDashboardSkillsTabProps) {
  const [seriesMetric, setSeriesMetric] = useState<SkillSeriesMetric>('total')

  if (loading && !data) {
    return <EmptyState title="Loading skill usage analytics…" />
  }

  if (!data || data.degraded) {
    return null
  }

  const { kpis, comparison: comp } = data
  const hasAnySkillData =
    kpis.totalLookups > 0 ||
    kpis.listSkillsCalls > 0 ||
    kpis.scriptRuns > 0 ||
    kpis.skillManagementCalls > 0 ||
    kpis.savedSkillCount > 0 ||
    data.skills.length > 0 ||
    data.unresolvedTargets.length > 0

  if (!hasAnySkillData) {
    return (
      <EmptyState
        title="No skills or skill usage recorded yet"
        actions={
          <Button size="sm" variant="default" onClick={onResetFilters}>
            Reset filters
          </Button>
        }
      >
        Save skills for a bot or trigger skill lookups (`list_skills`, `get_skill`, `run_skill_script`) to track skill usage over time.
      </EmptyState>
    )
  }

  return (
    <div className="og-bdash__tab-stack" data-testid="bots-dashboard-skills-panel">
      <section className="og-bdash__kpi-grid" aria-label="Skill usage summary" data-testid="bots-dashboard-skills-kpis">
        <article className="og-bdash__kpi-card" data-testid="kpi-skills-total-lookups">
          <div className="og-bdash__kpi-head">
            <span className="og-bdash__kpi-label">Skill Lookups (get_skill)</span>
            <SkillsDeltaPill delta={comp?.deltas.totalLookups} testId="kpi-skills-lookups-delta" />
          </div>
          <div className="og-bdash__kpi-value" data-testid="kpi-skills-total-lookups-value">
            {kpis.totalLookups}
          </div>
          <div className="og-bdash__kpi-sub">
            <span>Hits {kpis.lookupHitCount}</span>
            <span>Misses {kpis.lookupMissCount}</span>
            {kpis.lookupErrorCount > 0 && <span>Err {kpis.lookupErrorCount}</span>}
          </div>
        </article>

        <article className="og-bdash__kpi-card" data-testid="kpi-skills-list-calls">
          <div className="og-bdash__kpi-head">
            <span className="og-bdash__kpi-label">list_skills Calls</span>
            <SkillsDeltaPill delta={comp?.deltas.listSkillsCalls} />
          </div>
          <div className="og-bdash__kpi-value" data-testid="kpi-skills-list-calls-value">
            {kpis.listSkillsCalls}
          </div>
          <div className="og-bdash__kpi-sub">
            <span>Query-filtered {kpis.listSkillsFilteredCalls}</span>
            <span>Recent {kpis.listSkillsRecentCalls}</span>
          </div>
        </article>

        <article className="og-bdash__kpi-card" data-testid="kpi-skills-unique-looked-up">
          <div className="og-bdash__kpi-head">
            <span className="og-bdash__kpi-label">Unique Skills Looked Up</span>
            <SkillsDeltaPill delta={comp?.deltas.uniqueSkillsLookedUp} />
          </div>
          <div className="og-bdash__kpi-value" data-testid="kpi-skills-unique-looked-up-value">
            {kpis.uniqueSkillsLookedUp}
          </div>
          <div className="og-bdash__kpi-sub">
            <span>{kpis.savedSkillCount} saved skills total</span>
          </div>
        </article>

        <article className="og-bdash__kpi-card" data-testid="kpi-skills-script-runs">
          <div className="og-bdash__kpi-head">
            <span className="og-bdash__kpi-label">Script Runs (run_skill_script)</span>
            <SkillsDeltaPill delta={comp?.deltas.scriptRuns} testId="kpi-skills-scripts-delta" />
          </div>
          <div className="og-bdash__kpi-value" data-testid="kpi-skills-script-runs-value">
            {kpis.scriptRuns}
          </div>
          <div className="og-bdash__kpi-sub">
            <span>OK {kpis.scriptOkCount}</span>
            <span>Err {kpis.scriptErrorCount}</span>
            <span>Timeout {kpis.scriptTimedOutCount}</span>
            <span>Blocked {kpis.scriptBlockedCount}</span>
          </div>
        </article>

        <article className="og-bdash__kpi-card" data-testid="kpi-skills-never-looked-up">
          <div className="og-bdash__kpi-head">
            <span className="og-bdash__kpi-label">Saved Skills Never Looked Up</span>
          </div>
          <div className="og-bdash__kpi-value" data-testid="kpi-skills-never-looked-up-value">
            {kpis.savedSkillsNeverLookedUpCount}
          </div>
          <div className="og-bdash__kpi-sub">
            <span>{kpis.savedSkillsNotLookedUpInRangeCount} not looked up in range</span>
          </div>
        </article>

        <article className="og-bdash__kpi-card" data-testid="kpi-skills-hit-miss">
          <div className="og-bdash__kpi-head">
            <span className="og-bdash__kpi-label">Lookup Hit / Miss</span>
            <SkillsDeltaPill delta={comp?.deltas.lookupHitCount} />
          </div>
          <div className="og-bdash__kpi-value" data-testid="kpi-skills-hit-miss-value">
            {kpis.lookupHitCount} / {kpis.lookupMissCount}
          </div>
          <div className="og-bdash__kpi-sub">
            <span>Hit rate {formatMetricPercent(kpis.lookupHitRate)}</span>
            <span>{kpis.unresolvedTargetCount} unresolved targets</span>
            {kpis.skillManagementCalls > 0 && (
              <span>Mgmt {kpis.skillManagementCalls} (+{kpis.addSkillCalls}/-{kpis.removeSkillCalls})</span>
            )}
          </div>
        </article>
      </section>

      <section className="og-bdash__card">
        <div className="og-bdash__card-head">
          <div>
            <h2 className="og-bdash__card-title">Skill Lookups &amp; Script Runs Over Time</h2>
            <span className="og-bdash__card-note">
              Bucket: {BUCKET_LABELS[data.resolvedBucket] ?? data.resolvedBucket} · Allowlisted identifiers only (no skill instructions or arguments)
            </span>
          </div>
          <div className="og-bdash__presets">
            {(
              [
                ['total', 'All'],
                ['lookups', 'Lookups'],
                ['scripts', 'Script runs'],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                className={cx('og-bdash__chip', seriesMetric === m && 'og-bdash__chip--active')}
                onClick={() => setSeriesMetric(m)}
                data-testid={`bots-dashboard-skills-metric-${m}`}
              >
                {label}
              </button>
            ))}
            <select
              className="og-bdash__select"
              aria-label="Group skill usage over time by"
              value={groupBy}
              onChange={(e) => onGroupByChange(e.target.value as BotSkillSeriesGroupBy)}
              data-testid="bots-dashboard-skills-group-by"
            >
              {BOT_SKILL_SERIES_GROUP_BY_OPTIONS.map((g) => (
                <option key={g} value={g}>
                  By {SKILL_GROUP_BY_LABELS[g]}
                </option>
              ))}
            </select>
          </div>
        </div>
        <SkillsStackedChart
          series={data.timeSeries}
          resolvedBucket={data.resolvedBucket}
          groupBy={groupBy}
          metric={seriesMetric}
        />
      </section>

      <section className="og-bdash__card" aria-label="Per-skill usage table">
        <div className="og-bdash__card-head">
          <div>
            <h2 className="og-bdash__card-title">Saved &amp; Historical Skills</h2>
            <span className="og-bdash__card-note">
              Current saved skills and historical snapshots for renamed/deleted skills (unresolved misses shown separately below)
            </span>
          </div>
          <span className="og-bdash__card-note mono">
            {data.skills.length} {data.skills.length === 1 ? 'skill' : 'skills'}
          </span>
        </div>

        {data.skills.length === 0 ? (
          <div className="og-bdash__empty-inline">No saved or historical skills found for this filter.</div>
        ) : (
          <div className="og-bdash__table-wrap">
            <table className="og-bdash__table" data-testid="bots-dashboard-skills-table">
              <thead>
                <tr>
                  <th>Skill</th>
                  <th className="og-bdash__num">Lookups</th>
                  <th className="og-bdash__num">Unique bots</th>
                  <th>Last looked up</th>
                  <th className="og-bdash__num">Script runs</th>
                  <th>Script outcomes &amp; files</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {data.skills.map((row) => (
                  <tr
                    key={row.targetKey}
                    data-skill-key={row.targetKey}
                    data-skill-name={row.skillName}
                    data-testid="bots-dashboard-skill-row"
                  >
                    <td>
                      <div className="og-bdash__cell-stack">
                        <span className="mono">
                          {row.skillName}
                          {row.skillId !== null ? ` (#${row.skillId})` : ''}
                        </span>
                        <div className="og-bdash__badge-row">
                          {row.skillSource === 'library' ? (
                            <span className="og-bdash__badge og-bdash__badge--info" data-testid="skill-badge-source-library">
                              Library
                            </span>
                          ) : row.skillSource === 'external' ? (
                            <span
                              className="og-bdash__badge og-bdash__badge--info"
                              data-testid="skill-badge-source-external"
                              title={row.relativePath ? `${row.sourceLabel ?? 'External'}/${row.relativePath}` : undefined}
                            >
                              External{row.sourceLabel ? ` · ${row.sourceLabel}` : ''}
                            </span>
                          ) : (
                            <span className="og-bdash__badge" data-testid="skill-badge-source-local">
                              Local
                            </span>
                          )}
                          {row.botName && <span className="og-bdash__badge">{row.botName}</span>}
                          {row.missing && (
                            <span className="og-bdash__badge og-bdash__badge--warn" data-testid="skill-badge-missing">
                              Missing
                            </span>
                          )}
                          {row.deleted && (
                            <span className="og-bdash__badge og-bdash__badge--warn" data-testid="skill-badge-deleted">
                              Deleted
                            </span>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="og-bdash__num">{row.lookups}</td>
                    <td className="og-bdash__num">{row.uniqueBots}</td>
                    <td title={row.lastLookedUpAt ? fullDateTime(row.lastLookedUpAt) : row.allTimeLastLookedUpAt ? `All-time: ${fullDateTime(row.allTimeLastLookedUpAt)}` : ''}>
                      {row.lastLookedUpAt
                        ? relativeTime(row.lastLookedUpAt)
                        : row.allTimeLastLookedUpAt
                          ? `Prior (${relativeTime(row.allTimeLastLookedUpAt)})`
                          : 'Never'}
                    </td>
                    <td className="og-bdash__num">{row.scriptRuns}</td>
                    <td>
                      {row.scriptRuns === 0 ? (
                        <span className="og-bdash__card-note">—</span>
                      ) : (
                        <div className="og-bdash__cell-stack">
                          <div className="og-bdash__badge-row">
                            <span className="og-bdash__badge og-bdash__badge--success">ok {row.scriptOkCount}</span>
                            {row.scriptErrorCount > 0 && (
                              <span className="og-bdash__badge og-bdash__badge--danger">err {row.scriptErrorCount}</span>
                            )}
                            {row.scriptTimedOutCount > 0 && (
                              <span className="og-bdash__badge og-bdash__badge--warn">
                                timeout {row.scriptTimedOutCount}
                              </span>
                            )}
                            {row.scriptBlockedCount > 0 && (
                              <span className="og-bdash__badge og-bdash__badge--warn">
                                blocked {row.scriptBlockedCount}
                              </span>
                            )}
                            {row.avgScriptDurationMs !== null && (
                              <span className="og-bdash__badge">
                                avg {formatMetricLatency(row.avgScriptDurationMs)}
                              </span>
                            )}
                          </div>
                          {row.scripts.length > 0 && (
                            <span className="og-bdash__card-note mono">
                              {row.scripts.map((s) => `${s.scriptName} (${s.runs})`).join(', ')}
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td>
                      <div className="og-bdash__badge-row">
                        {row.neverLookedUp ? (
                          <span className="og-bdash__badge og-bdash__badge--warn" data-testid="skill-badge-never-looked-up">
                            Never looked up
                          </span>
                        ) : row.notLookedUpInPeriod ? (
                          <span className="og-bdash__badge og-bdash__badge--info" data-testid="skill-badge-not-looked-up-in-period">
                            Not looked up in period
                          </span>
                        ) : (
                          <span className="og-bdash__badge og-bdash__badge--success">Active</span>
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

      <section
        className="og-bdash__card"
        aria-label="Unresolved skill lookup targets"
        data-testid="bots-dashboard-unresolved-skills"
      >
        <div className="og-bdash__card-head">
          <div>
            <h2 className="og-bdash__card-title">Unresolved Lookup Targets (not_found)</h2>
            <span className="og-bdash__card-note">
              Skill names or IDs requested via get_skill that did not match any saved skill (kept separate from saved skills)
            </span>
          </div>
          <span className="og-bdash__card-note mono">
            {data.unresolvedTargets.length} {data.unresolvedTargets.length === 1 ? 'target' : 'targets'}
          </span>
        </div>

        {data.unresolvedTargets.length === 0 ? (
          <div className="og-bdash__empty-inline">No unresolved skill lookup misses in this range.</div>
        ) : (
          <div className="og-bdash__table-wrap">
            <table className="og-bdash__table" data-testid="bots-dashboard-unresolved-skills-table">
              <thead>
                <tr>
                  <th>Requested target</th>
                  <th className="og-bdash__num">Misses</th>
                  <th className="og-bdash__num">Unique bots</th>
                  <th>Last missed</th>
                </tr>
              </thead>
              <tbody>
                {data.unresolvedTargets.map((row) => (
                  <tr
                    key={row.targetKey}
                    data-target-key={row.targetKey}
                    data-testid="bots-dashboard-unresolved-skill-row"
                  >
                    <td className="mono">
                      <span>{row.targetLabel}</span>
                      {row.skillSource === 'library' && (
                        <span className="og-bdash__badge og-bdash__badge--info" data-testid="unresolved-badge-library">
                          {' '}Library
                        </span>
                      )}
                      {row.skillSource === 'external' && (
                        <span className="og-bdash__badge og-bdash__badge--info" data-testid="unresolved-badge-external">
                          {' '}External
                        </span>
                      )}
                    </td>
                    <td className="og-bdash__num">{row.missCount}</td>
                    <td className="og-bdash__num">{row.uniqueBots}</td>
                    <td title={fullDateTime(row.lastMissedAt)}>{relativeTime(row.lastMissedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
