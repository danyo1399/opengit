/**
 * SQLite-backed persistence, rollups, retention pruning, and aggregated SQL
 * queries for Bot tool-call, offered-tool, and skill-usage analytics (Issue #162).
 *
 * Privacy invariant: never stores tool arguments, tool outputs/results,
 * prompts, file contents, skill descriptions, skill instructions, attachment
 * contents, search queries, or secrets.
 */
import {
  BOT_METRICS_MAX_OFFERED_TOOLS_PER_TURN,
  computePercentile,
  computePreviousComparisonRange,
  floorToDayBucket,
  floorToHourBucket,
  floorToTimeBucket,
  formatMetricToolDisplayName,
  isBotSkillMetricSource,
  isBotSkillUsageAction,
  isBotSkillUsageOutcome,
  isBotToolCallStatus,
  isBotToolMetricSource,
  normalizeMetricToolName,
  resolveAutoTimeBucket,
  sanitizeSkillMetricName,
  sanitizeSkillScriptFilename,
  type BotMetricsDelta,
  type BotMetricsFilter,
  type BotMetricsFilterOptions,
  type BotMetricsResolvedTimeBucket,
  type BotRootTriggerKind,
  type BotSkillInclusionOrigin,
  type BotSkillMetricSource,
  type BotSkillSeriesGroupBy,
  type BotSkillsMetricsComparison,
  type BotSkillsMetricsDashboardData,
  type BotSkillsMetricsKpiSummary,
  type BotSkillsMetricsQuery,
  type BotSkillsMetricsSkillRow,
  type BotSkillsScriptBreakdownRow,
  type BotSkillsTimeSeriesBucket,
  type BotSkillsTimeSeriesSegment,
  type BotSkillsUnresolvedTargetRow,
  type BotSkillUsageAction,
  type BotSkillUsageOutcome,
  type BotToolCallStatus,
  type BotToolMetricSource,
  type BotToolSeriesGroupBy,
  type BotToolsMetricsComparison,
  type BotToolsMetricsDashboardData,
  type BotToolsMetricsKpiSummary,
  type BotToolsMetricsQuery,
  type BotToolsMetricsToolRow,
  type BotToolsTimeSeriesBucket,
  type BotToolsTimeSeriesSegment,
  type BotTurnCauseKind,
} from '../shared/botMetrics'
import { withTransaction, type SqliteDatabase } from './db/sqlite'

export interface KnownBotToolDescriptor {
  toolName: string
  category: string
  source: BotToolMetricSource
  mutating: boolean | null
}

export interface RecordBotToolCallMetricInput {
  callId: string
  exchangeId?: string | null
  turnId: string
  traceId: string
  botId: string
  botName: string
  toolName: string
  category?: string | null
  source?: BotToolMetricSource | null
  mutating?: boolean | null
  status: BotToolCallStatus
  errorCategory?: string | null
  durationMs: number
  provider?: string | null
  model?: string | null
  api?: string | null
  reasoningLevel?: string | null
  causeKind?: BotTurnCauseKind
  triggerKind?: BotRootTriggerKind
  delegationDepth?: number
  parentBotId?: string | null
  createdAt: number
  completedAt?: number
}

export interface OfferedToolSnapshotItem {
  toolName: string
  category?: string | null
  source?: BotToolMetricSource | null
  mutating?: boolean | null
}

export interface RecordTurnOfferedToolsInput {
  turnId: string
  traceId: string
  botId: string
  botName: string
  tools: readonly (string | OfferedToolSnapshotItem)[]
  provider?: string | null
  model?: string | null
  api?: string | null
  reasoningLevel?: string | null
  causeKind?: BotTurnCauseKind
  triggerKind?: BotRootTriggerKind
  delegationDepth?: number
  parentBotId?: string | null
  createdAt: number
}

export interface RecordBotSkillUsageMetricInput {
  eventId: string
  callId?: string | null
  exchangeId?: string | null
  turnId: string
  traceId: string
  botId: string
  botName: string
  action: BotSkillUsageAction
  skillSource?: BotSkillMetricSource | null
  skillRefId?: string | null
  sourceId?: string | null
  sourceLabel?: string | null
  relativePath?: string | null
  inclusionOrigin?: BotSkillInclusionOrigin | null
  skillId?: number | null
  skillName?: string | null
  targetKey?: string | null
  resolved?: boolean
  queryFiltered?: boolean | null
  scriptName?: string | null
  scriptRuntime?: string | null
  outcome: BotSkillUsageOutcome
  durationMs: number
  provider?: string | null
  model?: string | null
  api?: string | null
  reasoningLevel?: string | null
  causeKind?: BotTurnCauseKind
  triggerKind?: BotRootTriggerKind
  delegationDepth?: number
  parentBotId?: string | null
  createdAt: number
}

export interface PruneToolAndSkillMetricsResult {
  rawToolCalls: number
  rawOfferedTools: number
  rawSkillUsage: number
  toolRollups: number
  skillRollups: number
}

export interface BotToolSkillMetricsSubStore {
  recordToolCallMetric(input: RecordBotToolCallMetricInput): { inserted: boolean }
  recordTurnOfferedTools(input: RecordTurnOfferedToolsInput): { insertedCount: number }
  recordSkillUsageMetric(input: RecordBotSkillUsageMetricInput): { inserted: boolean }
  pruneInTx(rawCutoff: number, rollupCutoff: number, pruneRaw: boolean, pruneRollups: boolean): PruneToolAndSkillMetricsResult
  queryToolsDashboard(
    query: BotToolsMetricsQuery,
    options?: {
      recordingEnabled?: boolean
      now?: number
      knownTools?: readonly KnownBotToolDescriptor[]
      filterOptions?: BotMetricsFilterOptions
    },
  ): BotToolsMetricsDashboardData
  querySkillsDashboard(
    query: BotSkillsMetricsQuery,
    options?: {
      recordingEnabled?: boolean
      now?: number
      filterOptions?: BotMetricsFilterOptions
    },
  ): BotSkillsMetricsDashboardData
}

function num(value: unknown): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

function nullableNum(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function cleanStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function nullableStr(value: unknown): string | null {
  const s = cleanStr(value)
  return s || null
}

function computeDelta(current: number | null, previous: number | null): BotMetricsDelta {
  if (current === null || previous === null) {
    return { current, previous, absolute: null, percent: null }
  }
  const absolute = current - previous
  const percent = previous === 0 ? (current === 0 ? 0 : null) : absolute / Math.abs(previous)
  return { current, previous, absolute, percent }
}

function normalizeCategory(raw: string | null | undefined): string {
  const s = cleanStr(raw)
  return s ? s.slice(0, 48) : 'unknown'
}

function normalizeSource(raw: string | null | undefined): BotToolMetricSource {
  return isBotToolMetricSource(raw) ? raw : 'unknown'
}

function normalizeErrorCat(raw: string | null | undefined): string | null {
  const s = cleanStr(raw)
  if (!s) return null
  return s.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 48)
}

function mutatingToInt(value: boolean | null | undefined): number | null {
  if (value === true) return 1
  if (value === false) return 0
  return null
}

function intToMutating(value: unknown): boolean | null {
  if (value === null || value === undefined) return null
  const n = Number(value)
  if (n === 1) return true
  if (n === 0) return false
  return null
}

export function createBotToolSkillMetricsSubStore(
  db: SqliteDatabase,
  getFilterOptions: () => BotMetricsFilterOptions,
): BotToolSkillMetricsSubStore {
  const stmtInsertToolCallIgnore = db.prepare(`
    INSERT OR IGNORE INTO bot_tool_call_metrics (
      call_id, exchange_id, turn_id, trace_id, bot_id, bot_name,
      tool_name, category, source, mutating, status, error_category, duration_ms,
      provider, model, api, reasoning_level, cause_kind, trigger_kind,
      delegation_depth, parent_bot_id, created_at, completed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const stmtUpsertToolRollupCall = db.prepare(`
    INSERT INTO bot_tool_metrics_rollups (
      granularity, bucket_start, bot_id, bot_name, tool_name, category, source, mutating,
      provider, model, api, reasoning_level, trigger_kind, cause_kind,
      delegation_depth, parent_bot_id,
      call_count, ok_count, error_count, denied_count, blocked_count, aborted_count,
      duration_ms_sum, duration_ms_max, offered_turn_count, last_called_at, last_offered_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?,
      1, ?, ?, ?, ?, ?,
      ?, ?, 0, ?, NULL, ?
    )
    ON CONFLICT(
      granularity, bucket_start, bot_id, tool_name, category, source,
      provider, model, api, reasoning_level, trigger_kind, cause_kind,
      delegation_depth, parent_bot_id
    ) DO UPDATE SET
      bot_name = CASE WHEN excluded.bot_name != '' THEN excluded.bot_name ELSE bot_tool_metrics_rollups.bot_name END,
      mutating = CASE WHEN excluded.mutating >= 0 THEN excluded.mutating ELSE bot_tool_metrics_rollups.mutating END,
      call_count = bot_tool_metrics_rollups.call_count + 1,
      ok_count = bot_tool_metrics_rollups.ok_count + excluded.ok_count,
      error_count = bot_tool_metrics_rollups.error_count + excluded.error_count,
      denied_count = bot_tool_metrics_rollups.denied_count + excluded.denied_count,
      blocked_count = bot_tool_metrics_rollups.blocked_count + excluded.blocked_count,
      aborted_count = bot_tool_metrics_rollups.aborted_count + excluded.aborted_count,
      duration_ms_sum = bot_tool_metrics_rollups.duration_ms_sum + excluded.duration_ms_sum,
      duration_ms_max = MAX(bot_tool_metrics_rollups.duration_ms_max, excluded.duration_ms_max),
      last_called_at = MAX(COALESCE(bot_tool_metrics_rollups.last_called_at, 0), excluded.last_called_at),
      updated_at = MAX(bot_tool_metrics_rollups.updated_at, excluded.updated_at)
  `)

  const stmtInsertOfferedToolIgnore = db.prepare(`
    INSERT OR IGNORE INTO bot_turn_offered_tools (
      turn_id, tool_name, trace_id, bot_id, bot_name,
      category, source, mutating,
      provider, model, api, reasoning_level, cause_kind, trigger_kind,
      delegation_depth, parent_bot_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const stmtUpsertToolRollupOffered = db.prepare(`
    INSERT INTO bot_tool_metrics_rollups (
      granularity, bucket_start, bot_id, bot_name, tool_name, category, source, mutating,
      provider, model, api, reasoning_level, trigger_kind, cause_kind,
      delegation_depth, parent_bot_id,
      call_count, ok_count, error_count, denied_count, blocked_count, aborted_count,
      duration_ms_sum, duration_ms_max, offered_turn_count, last_called_at, last_offered_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?,
      0, 0, 0, 0, 0, 0,
      0, 0, 1, NULL, ?, ?
    )
    ON CONFLICT(
      granularity, bucket_start, bot_id, tool_name, category, source,
      provider, model, api, reasoning_level, trigger_kind, cause_kind,
      delegation_depth, parent_bot_id
    ) DO UPDATE SET
      bot_name = CASE WHEN excluded.bot_name != '' THEN excluded.bot_name ELSE bot_tool_metrics_rollups.bot_name END,
      mutating = CASE WHEN excluded.mutating >= 0 THEN excluded.mutating ELSE bot_tool_metrics_rollups.mutating END,
      offered_turn_count = bot_tool_metrics_rollups.offered_turn_count + 1,
      last_offered_at = MAX(COALESCE(bot_tool_metrics_rollups.last_offered_at, 0), excluded.last_offered_at),
      updated_at = MAX(bot_tool_metrics_rollups.updated_at, excluded.updated_at)
  `)

  const stmtInsertSkillUsageIgnore = db.prepare(`
    INSERT OR IGNORE INTO bot_skill_usage_metrics (
      event_id, call_id, exchange_id, turn_id, trace_id, bot_id, bot_name,
      action, skill_source, skill_ref_id, source_id, source_label, relative_path, inclusion_origin,
      skill_id, skill_name, target_key, resolved, query_filtered,
      script_name, script_runtime, outcome, duration_ms,
      provider, model, api, reasoning_level, cause_kind, trigger_kind,
      delegation_depth, parent_bot_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const stmtUpsertSkillRollup = db.prepare(`
    INSERT INTO bot_skill_metrics_rollups (
      granularity, bucket_start, bot_id, bot_name, action, target_key,
      skill_source, skill_ref_id, source_label, relative_path,
      skill_id, skill_name, resolved, script_name, outcome, query_filtered,
      provider, model, api, reasoning_level, trigger_kind, cause_kind,
      delegation_depth, parent_bot_id,
      event_count, duration_ms_sum, last_used_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?,
      1, ?, ?, ?
    )
    ON CONFLICT(
      granularity, bucket_start, bot_id, action, target_key, resolved,
      script_name, outcome, query_filtered, provider, model, api,
      reasoning_level, trigger_kind, cause_kind, delegation_depth, parent_bot_id
    ) DO UPDATE SET
      bot_name = CASE WHEN excluded.bot_name != '' THEN excluded.bot_name ELSE bot_skill_metrics_rollups.bot_name END,
      skill_source = CASE WHEN excluded.skill_source != '' THEN excluded.skill_source ELSE bot_skill_metrics_rollups.skill_source END,
      skill_ref_id = CASE WHEN excluded.skill_ref_id != '' THEN excluded.skill_ref_id ELSE bot_skill_metrics_rollups.skill_ref_id END,
      source_label = CASE WHEN excluded.source_label != '' THEN excluded.source_label ELSE bot_skill_metrics_rollups.source_label END,
      relative_path = CASE WHEN excluded.relative_path != '' THEN excluded.relative_path ELSE bot_skill_metrics_rollups.relative_path END,
      skill_id = CASE WHEN excluded.skill_id > 0 THEN excluded.skill_id ELSE bot_skill_metrics_rollups.skill_id END,
      skill_name = CASE WHEN excluded.skill_name != '' THEN excluded.skill_name ELSE bot_skill_metrics_rollups.skill_name END,
      event_count = bot_skill_metrics_rollups.event_count + 1,
      duration_ms_sum = bot_skill_metrics_rollups.duration_ms_sum + excluded.duration_ms_sum,
      last_used_at = MAX(bot_skill_metrics_rollups.last_used_at, excluded.last_used_at),
      updated_at = MAX(bot_skill_metrics_rollups.updated_at, excluded.updated_at)
  `)

  const stmtPruneRawToolCalls = db.prepare('DELETE FROM bot_tool_call_metrics WHERE created_at < ?')
  const stmtPruneRawOfferedTools = db.prepare('DELETE FROM bot_turn_offered_tools WHERE created_at < ?')
  const stmtPruneRawSkillUsage = db.prepare('DELETE FROM bot_skill_usage_metrics WHERE created_at < ?')
  const stmtPruneToolRollups = db.prepare('DELETE FROM bot_tool_metrics_rollups WHERE bucket_start < ?')
  const stmtPruneSkillRollups = db.prepare('DELETE FROM bot_skill_metrics_rollups WHERE bucket_start < ?')

  function buildCommonWhere(
    filter: BotMetricsFilter & { category?: string | null; toolName?: string | null },
    alias: string,
    timeCol: string,
    fromMs: number,
    toMs: number,
    options: { isRollup?: boolean; includeToolFilters?: boolean } = {},
  ): { clause: string; params: Array<string | number> } {
    const col = (name: string) => (alias ? `${alias}.${name}` : name)
    const conditions: string[] = []
    const params: Array<string | number> = []

    if (options.isRollup) {
      conditions.push(`${col(timeCol)} >= ? AND ${col(timeCol)} < ?`)
    } else {
      conditions.push(`${col(timeCol)} >= ? AND ${col(timeCol)} <= ?`)
    }
    params.push(Math.floor(fromMs), Math.floor(toMs))

    if (filter.botIds && filter.botIds.length > 0) {
      const cleanIds = [...new Set(filter.botIds.map((id) => id.trim()).filter(Boolean))]
      if (cleanIds.length > 0) {
        conditions.push(`${col('bot_id')} IN (${cleanIds.map(() => '?').join(', ')})`)
        params.push(...cleanIds)
      }
    }
    if (filter.childBotId?.trim()) {
      conditions.push(`${col('bot_id')} = ?`)
      params.push(filter.childBotId.trim())
    }
    if (filter.parentBotId?.trim()) {
      conditions.push(`${col('parent_bot_id')} = ?`)
      params.push(filter.parentBotId.trim())
    }
    if (filter.provider?.trim()) {
      conditions.push(`${col('provider')} = ?`)
      params.push(filter.provider.trim())
    }
    if (filter.model?.trim()) {
      conditions.push(`${col('model')} = ?`)
      params.push(filter.model.trim())
    }
    if (filter.api?.trim()) {
      conditions.push(`${col('api')} = ?`)
      params.push(filter.api.trim())
    }
    if (filter.reasoningLevel?.trim()) {
      conditions.push(`${col('reasoning_level')} = ?`)
      params.push(filter.reasoningLevel.trim())
    }
    if (filter.triggerKind) {
      conditions.push(`${col('trigger_kind')} = ?`)
      params.push(filter.triggerKind)
    }
    if (filter.causeKind) {
      conditions.push(`${col('cause_kind')} = ?`)
      params.push(filter.causeKind)
    }
    if (typeof filter.delegationDepth === 'number' && Number.isFinite(filter.delegationDepth) && filter.delegationDepth >= 0) {
      conditions.push(`${col('delegation_depth')} = ?`)
      params.push(Math.floor(filter.delegationDepth))
    }
    if (typeof filter.minDelegationDepth === 'number' && Number.isFinite(filter.minDelegationDepth) && filter.minDelegationDepth >= 0) {
      conditions.push(`${col('delegation_depth')} >= ?`)
      params.push(Math.floor(filter.minDelegationDepth))
    }
    if (options.includeToolFilters) {
      if (filter.category?.trim()) {
        conditions.push(`${col('category')} = ?`)
        params.push(filter.category.trim())
      }
      if (filter.toolName?.trim()) {
        conditions.push(`${col('tool_name')} = ?`)
        params.push(filter.toolName.trim())
      }
    }
    return { clause: conditions.join(' AND '), params }
  }

  function resolveTableRawSplit(
    tableName: 'bot_tool_call_metrics' | 'bot_turn_offered_tools' | 'bot_skill_usage_metrics',
    fromMs: number,
    toMs: number,
    rollupGran: 'hour' | 'day',
  ): { rawFrom: number; useRollupsBeforeRaw: boolean; rollupToExclusive: number } {
    const row = db.prepare(`SELECT MIN(created_at) AS min_raw FROM ${tableName}`).get()
    const minRaw = nullableNum(row?.min_raw)
    if (minRaw === null) {
      return { rawFrom: toMs + 1, useRollupsBeforeRaw: true, rollupToExclusive: toMs + 1 }
    }
    const alignedMinRaw = rollupGran === 'hour' ? floorToHourBucket(minRaw) : floorToDayBucket(minRaw)
    if (fromMs < alignedMinRaw) {
      return { rawFrom: minRaw, useRollupsBeforeRaw: true, rollupToExclusive: Math.min(alignedMinRaw, toMs + 1) }
    }
    return { rawFrom: fromMs, useRollupsBeforeRaw: false, rollupToExclusive: fromMs }
  }

  // ==========================================================================
  // Tools Analytics Queries
  // ==========================================================================

  interface ToolRangeComputed {
    kpis: BotToolsMetricsKpiSummary
    tools: BotToolsMetricsToolRow[]
    unused: BotToolsMetricsDashboardData['unused']
    categories: string[]
  }

  function computeToolsForRange(
    filter: BotToolsMetricsQuery,
    knownTools: readonly KnownBotToolDescriptor[],
  ): ToolRangeComputed {
    const fromMs = Math.floor(filter.from)
    const toMs = Math.floor(filter.to)
    const rollupGran: 'hour' | 'day' = toMs - fromMs <= 7 * 24 * 60 * 60 * 1_000 ? 'hour' : 'day'
    const callSplit = resolveTableRawSplit('bot_tool_call_metrics', fromMs, toMs, rollupGran)
    const offeredSplit = resolveTableRawSplit('bot_turn_offered_tools', fromMs, toMs, rollupGran)

    interface ToolAcc {
      toolName: string
      category: string
      source: BotToolMetricSource
      mutating: boolean | null
      calls: number
      okCount: number
      errorCount: number
      deniedCount: number
      blockedCount: number
      abortedCount: number
      durationSum: number
      durations: number[]
      bots: Set<string>
      offeredTurns: number
      lastCalledAt: number | null
      latestRetainedExchangeId: string | null
      latestBotId: string | null
      allTimeCalls: number
      allTimeLastCalledAt: number | null
      seenInHistory: boolean
    }

    const byTool = new Map<string, ToolAcc>()
    const allCategories = new Set<string>()
    const ensureTool = (
      toolName: string,
      meta?: { category?: string; source?: BotToolMetricSource; mutating?: boolean | null },
    ): ToolAcc => {
      let acc = byTool.get(toolName)
      if (!acc) {
        acc = {
          toolName,
          category: meta?.category || 'unknown',
          source: meta?.source || 'unknown',
          mutating: meta?.mutating ?? null,
          calls: 0,
          okCount: 0,
          errorCount: 0,
          deniedCount: 0,
          blockedCount: 0,
          abortedCount: 0,
          durationSum: 0,
          durations: [],
          bots: new Set(),
          offeredTurns: 0,
          lastCalledAt: null,
          latestRetainedExchangeId: null,
          latestBotId: null,
          allTimeCalls: 0,
          allTimeLastCalledAt: null,
          seenInHistory: false,
        }
        byTool.set(toolName, acc)
      } else {
        if (acc.category === 'unknown' && meta?.category && meta.category !== 'unknown') acc.category = meta.category
        if (acc.source === 'unknown' && meta?.source && meta.source !== 'unknown') acc.source = meta.source
        if (acc.mutating === null && meta?.mutating !== undefined && meta.mutating !== null) acc.mutating = meta.mutating
      }
      if (acc.category) allCategories.add(acc.category)
      return acc
    }

    // Seed known catalog tools (matching optional category/toolName filters).
    for (const kt of knownTools) {
      const normalized = normalizeMetricToolName(kt.toolName)
      if (!normalized) continue
      const cat = normalizeCategory(kt.category)
      allCategories.add(cat)
      if (filter.category?.trim() && cat !== filter.category.trim()) continue
      if (filter.toolName?.trim() && normalized !== filter.toolName.trim()) continue
      ensureTool(normalized, { category: cat, source: kt.source, mutating: kt.mutating })
    }

    const turnIdsInRange = new Set<string>()
    const allDurations: number[] = []
    let usedRollups = false

    // 1. Raw tool calls in [callSplit.rawFrom, toMs]
    if (callSplit.rawFrom <= toMs) {
      const { clause, params } = buildCommonWhere(filter, 'tc', 'created_at', callSplit.rawFrom, toMs, {
        includeToolFilters: true,
      })
      const rows = db
        .prepare(
          `SELECT
             tc.tool_name, tc.category, tc.source, tc.mutating,
             tc.status, tc.duration_ms, tc.bot_id, tc.turn_id, tc.created_at,
             CASE WHEN ex.id IS NOT NULL THEN tc.exchange_id ELSE NULL END AS retained_exchange_id
           FROM bot_tool_call_metrics tc
           LEFT JOIN bot_ai_exchanges ex ON ex.id = tc.exchange_id
           WHERE ${clause}
           ORDER BY tc.created_at ASC`,
        )
        .all(...params)

      for (const row of rows) {
        const toolName = cleanStr(row.tool_name)
        if (!toolName) continue
        const acc = ensureTool(toolName, {
          category: normalizeCategory(nullableStr(row.category)),
          source: normalizeSource(nullableStr(row.source)),
          mutating: intToMutating(row.mutating),
        })
        acc.seenInHistory = true
        acc.calls += 1
        const st = cleanStr(row.status)
        if (st === 'ok') acc.okCount += 1
        else if (st === 'error') acc.errorCount += 1
        else if (st === 'denied') acc.deniedCount += 1
        else if (st === 'blocked') acc.blockedCount += 1
        else if (st === 'aborted') acc.abortedCount += 1
        const dur = Math.max(0, num(row.duration_ms))
        acc.durationSum += dur
        acc.durations.push(dur)
        allDurations.push(dur)
        const botId = cleanStr(row.bot_id)
        if (botId) acc.bots.add(botId)
        const turnId = cleanStr(row.turn_id)
        if (turnId) turnIdsInRange.add(turnId)
        const at = num(row.created_at)
        if (acc.lastCalledAt === null || at >= acc.lastCalledAt) {
          acc.lastCalledAt = at
          acc.latestBotId = botId || acc.latestBotId
          const retEx = nullableStr(row.retained_exchange_id)
          if (retEx) acc.latestRetainedExchangeId = retEx
        }
      }
    }

    // 2. Rollup tool calls prior to raw window
    if (callSplit.useRollupsBeforeRaw && fromMs < callSplit.rollupToExclusive) {
      const bucketFrom = rollupGran === 'hour' ? floorToHourBucket(fromMs) : floorToDayBucket(fromMs)
      const { clause, params } = buildCommonWhere(filter, 'r', 'bucket_start', bucketFrom, callSplit.rollupToExclusive, {
        isRollup: true,
        includeToolFilters: true,
      })
      const rows = db
        .prepare(
          `SELECT
             r.tool_name, r.category, r.source, r.mutating, r.bot_id,
             SUM(r.call_count) AS call_count,
             SUM(r.ok_count) AS ok_count,
             SUM(r.error_count) AS error_count,
             SUM(r.denied_count) AS denied_count,
             SUM(r.blocked_count) AS blocked_count,
             SUM(r.aborted_count) AS aborted_count,
             SUM(r.duration_ms_sum) AS duration_ms_sum,
             MAX(r.last_called_at) AS last_called_at
           FROM bot_tool_metrics_rollups r
           WHERE r.granularity = ? AND r.call_count > 0 AND ${clause}
           GROUP BY r.tool_name, r.category, r.source, r.mutating, r.bot_id`,
        )
        .all(rollupGran, ...params)

      for (const row of rows) {
        const count = num(row.call_count)
        if (count <= 0) continue
        usedRollups = true
        const toolName = cleanStr(row.tool_name)
        if (!toolName) continue
        const acc = ensureTool(toolName, {
          category: normalizeCategory(nullableStr(row.category)),
          source: normalizeSource(nullableStr(row.source)),
          mutating: intToMutating(row.mutating),
        })
        acc.seenInHistory = true
        acc.calls += count
        acc.okCount += num(row.ok_count)
        acc.errorCount += num(row.error_count)
        acc.deniedCount += num(row.denied_count)
        acc.blockedCount += num(row.blocked_count)
        acc.abortedCount += num(row.aborted_count)
        acc.durationSum += num(row.duration_ms_sum)
        const botId = cleanStr(row.bot_id)
        if (botId) acc.bots.add(botId)
        const lastAt = nullableNum(row.last_called_at)
        if (lastAt !== null && (acc.lastCalledAt === null || lastAt > acc.lastCalledAt)) {
          acc.lastCalledAt = lastAt
          acc.latestBotId = botId || acc.latestBotId
        }
      }
    }

    // 3. Raw offered tools in [offeredSplit.rawFrom, toMs]
    if (offeredSplit.rawFrom <= toMs) {
      const { clause, params } = buildCommonWhere(filter, 'ot', 'created_at', offeredSplit.rawFrom, toMs, {
        includeToolFilters: true,
      })
      const rows = db
        .prepare(
          `SELECT
             ot.tool_name, ot.category, ot.source, ot.mutating, ot.turn_id
           FROM bot_turn_offered_tools ot
           WHERE ${clause}`,
        )
        .all(...params)

      for (const row of rows) {
        const toolName = cleanStr(row.tool_name)
        if (!toolName) continue
        const acc = ensureTool(toolName, {
          category: normalizeCategory(nullableStr(row.category)),
          source: normalizeSource(nullableStr(row.source)),
          mutating: intToMutating(row.mutating),
        })
        acc.seenInHistory = true
        acc.offeredTurns += 1
        const turnId = cleanStr(row.turn_id)
        if (turnId) turnIdsInRange.add(turnId)
      }
    }

    // 4. Rollup offered tools prior to raw window
    if (offeredSplit.useRollupsBeforeRaw && fromMs < offeredSplit.rollupToExclusive) {
      const bucketFrom = rollupGran === 'hour' ? floorToHourBucket(fromMs) : floorToDayBucket(fromMs)
      const { clause, params } = buildCommonWhere(
        filter,
        'r',
        'bucket_start',
        bucketFrom,
        offeredSplit.rollupToExclusive,
        { isRollup: true, includeToolFilters: true },
      )
      const rows = db
        .prepare(
          `SELECT
             r.tool_name, r.category, r.source, r.mutating,
             SUM(r.offered_turn_count) AS offered_turns
           FROM bot_tool_metrics_rollups r
           WHERE r.granularity = ? AND r.offered_turn_count > 0 AND ${clause}
           GROUP BY r.tool_name, r.category, r.source, r.mutating`,
        )
        .all(rollupGran, ...params)

      for (const row of rows) {
        const offered = num(row.offered_turns)
        if (offered <= 0) continue
        usedRollups = true
        const toolName = cleanStr(row.tool_name)
        if (!toolName) continue
        const acc = ensureTool(toolName, {
          category: normalizeCategory(nullableStr(row.category)),
          source: normalizeSource(nullableStr(row.source)),
          mutating: intToMutating(row.mutating),
        })
        acc.seenInHistory = true
        acc.offeredTurns += offered
      }
    }

    // 5. All-time call history (raw + daily rollups, scoped to botIds if filtered)
    //    so we accurately distinguish "not called in selected range" vs "never called since recording began"
    //    and also discover tools offered/called in other periods ("not offered in period").
    const botFilterConds: string[] = []
    const botFilterParams: Array<string | number> = []
    if (filter.botIds && filter.botIds.length > 0) {
      const cleanIds = [...new Set(filter.botIds.map((id) => id.trim()).filter(Boolean))]
      if (cleanIds.length > 0) {
        botFilterConds.push(`bot_id IN (${cleanIds.map(() => '?').join(', ')})`)
        botFilterParams.push(...cleanIds)
      }
    }
    const botWhere = botFilterConds.length > 0 ? `WHERE ${botFilterConds.join(' AND ')}` : ''
    const rollupBotWhere =
      botFilterConds.length > 0 ? `WHERE granularity = 'day' AND ${botFilterConds.join(' AND ')}` : "WHERE granularity = 'day'"

    // Check daily rollups (covers entire 2-year history without overlapping raw since every insert updates rollups!)
    const allTimeRollupRows = db
      .prepare(
        `SELECT
           tool_name, category, source, mutating,
           SUM(call_count) AS total_calls,
           MAX(last_called_at) AS last_called_at
         FROM bot_tool_metrics_rollups
         ${rollupBotWhere}
         GROUP BY tool_name`,
      )
      .all(...botFilterParams)

    for (const row of allTimeRollupRows) {
      const toolName = cleanStr(row.tool_name)
      if (!toolName) continue
      const cat = normalizeCategory(nullableStr(row.category))
      allCategories.add(cat)
      if (filter.category?.trim() && cat !== filter.category.trim()) continue
      if (filter.toolName?.trim() && toolName !== filter.toolName.trim()) continue
      const acc = ensureTool(toolName, {
        category: cat,
        source: normalizeSource(nullableStr(row.source)),
        mutating: intToMutating(row.mutating),
      })
      acc.seenInHistory = true
      const totalCalls = num(row.total_calls)
      if (totalCalls > acc.allTimeCalls) acc.allTimeCalls = totalCalls
      const lastAt = nullableNum(row.last_called_at)
      if (lastAt !== null && (acc.allTimeLastCalledAt === null || lastAt > acc.allTimeLastCalledAt)) {
        acc.allTimeLastCalledAt = lastAt
      }
    }

    // Also inspect raw table in case tests inserted directly into raw without rollups or vice versa
    const allTimeRawRows = db
      .prepare(
        `SELECT
           tool_name, category, source, mutating,
           COUNT(*) AS total_calls,
           MAX(created_at) AS last_called_at
         FROM bot_tool_call_metrics
         ${botWhere}
         GROUP BY tool_name`,
      )
      .all(...botFilterParams)

    for (const row of allTimeRawRows) {
      const toolName = cleanStr(row.tool_name)
      if (!toolName) continue
      const cat = normalizeCategory(nullableStr(row.category))
      allCategories.add(cat)
      if (filter.category?.trim() && cat !== filter.category.trim()) continue
      if (filter.toolName?.trim() && toolName !== filter.toolName.trim()) continue
      const acc = ensureTool(toolName, {
        category: cat,
        source: normalizeSource(nullableStr(row.source)),
        mutating: intToMutating(row.mutating),
      })
      acc.seenInHistory = true
      const totalCalls = num(row.total_calls)
      if (totalCalls > acc.allTimeCalls) acc.allTimeCalls = totalCalls
      const lastAt = nullableNum(row.last_called_at)
      if (lastAt !== null && (acc.allTimeLastCalledAt === null || lastAt > acc.allTimeLastCalledAt)) {
        acc.allTimeLastCalledAt = lastAt
      }
    }

    // Also include turns from bot_turns matching the time/bot/lineage filters for accurate calls/turn denominator
    {
      const turnConds: string[] = ['started_at >= ? AND started_at <= ?']
      const turnParams: Array<string | number> = [fromMs, toMs]
      if (filter.botIds && filter.botIds.length > 0) {
        const cleanIds = [...new Set(filter.botIds.map((id) => id.trim()).filter(Boolean))]
        if (cleanIds.length > 0) {
          turnConds.push(`bot_id IN (${cleanIds.map(() => '?').join(', ')})`)
          turnParams.push(...cleanIds)
        }
      }
      if (filter.childBotId?.trim()) {
        turnConds.push('bot_id = ?')
        turnParams.push(filter.childBotId.trim())
      }
      if (filter.parentBotId?.trim()) {
        turnConds.push('parent_bot_id = ?')
        turnParams.push(filter.parentBotId.trim())
      }
      if (filter.triggerKind) {
        turnConds.push('trigger_kind = ?')
        turnParams.push(filter.triggerKind)
      }
      if (filter.causeKind) {
        turnConds.push('cause_kind = ?')
        turnParams.push(filter.causeKind)
      }
      if (typeof filter.delegationDepth === 'number' && Number.isFinite(filter.delegationDepth) && filter.delegationDepth >= 0) {
        turnConds.push('delegation_depth = ?')
        turnParams.push(Math.floor(filter.delegationDepth))
      }
      if (typeof filter.minDelegationDepth === 'number' && Number.isFinite(filter.minDelegationDepth) && filter.minDelegationDepth >= 0) {
        turnConds.push('delegation_depth >= ?')
        turnParams.push(Math.floor(filter.minDelegationDepth))
      }
      // Only merge bot_turns when model/provider/category/tool filters aren't narrowing beyond turn-level
      if (!filter.provider?.trim() && !filter.model?.trim() && !filter.api?.trim() && !filter.reasoningLevel?.trim() && !filter.category?.trim() && !filter.toolName?.trim()) {
        const turnRows = db
          .prepare(`SELECT turn_id FROM bot_turns WHERE ${turnConds.join(' AND ')}`)
          .all(...turnParams)
        for (const r of turnRows) {
          const tid = cleanStr(r.turn_id)
          if (tid) turnIdsInRange.add(tid)
        }
      }
    }

    // Build rows and aggregate KPIs
    let totalCalls = 0
    let okCount = 0
    let errorCount = 0
    let deniedCount = 0
    let blockedCount = 0
    let abortedCount = 0
    let totalDurationSum = 0
    let distinctToolsUsed = 0
    let distinctToolsOffered = 0

    const toolRows: BotToolsMetricsToolRow[] = []
    for (const acc of byTool.values()) {
      const effectiveAllTimeCalls = Math.max(acc.allTimeCalls, acc.calls)
      const effectiveAllTimeLast =
        acc.allTimeLastCalledAt !== null && acc.lastCalledAt !== null
          ? Math.max(acc.allTimeLastCalledAt, acc.lastCalledAt)
          : (acc.lastCalledAt ?? acc.allTimeLastCalledAt)

      const { displayName, mcpServer } = formatMetricToolDisplayName(acc.toolName)
      const sortedDurs = acc.durations.slice().sort((a, b) => a - b)
      const errorRate = acc.calls > 0 ? acc.errorCount / acc.calls : null
      const errorDeniedRate = acc.calls > 0 ? (acc.errorCount + acc.deniedCount) / acc.calls : null
      const avgDurationMs = acc.calls > 0 ? acc.durationSum / acc.calls : null
      const p95DurationMs = computePercentile(sortedDurs, 0.95)
      const neverCalledAllTime = effectiveAllTimeCalls === 0
      const notCalledInRange = acc.calls === 0
      const offeredNeverCalled = acc.offeredTurns > 0 && acc.calls === 0 && neverCalledAllTime
      const notOfferedInRange = acc.offeredTurns === 0 && acc.calls === 0

      totalCalls += acc.calls
      okCount += acc.okCount
      errorCount += acc.errorCount
      deniedCount += acc.deniedCount
      blockedCount += acc.blockedCount
      abortedCount += acc.abortedCount
      totalDurationSum += acc.durationSum
      if (acc.calls > 0) distinctToolsUsed += 1
      if (acc.offeredTurns > 0) distinctToolsOffered += 1

      toolRows.push({
        toolName: acc.toolName,
        displayName,
        mcpServer,
        category: acc.category,
        source: acc.source,
        mutating: acc.mutating,
        calls: acc.calls,
        okCount: acc.okCount,
        errorCount: acc.errorCount,
        deniedCount: acc.deniedCount,
        blockedCount: acc.blockedCount,
        abortedCount: acc.abortedCount,
        errorRate,
        errorDeniedRate,
        avgDurationMs,
        p95DurationMs,
        uniqueBots: acc.bots.size,
        offeredTurns: acc.offeredTurns,
        lastCalledAt: acc.lastCalledAt,
        allTimeCalls: effectiveAllTimeCalls,
        allTimeLastCalledAt: effectiveAllTimeLast,
        offeredNeverCalled,
        notCalledInRange,
        neverCalledAllTime,
        notOfferedInRange,
        latestRetainedExchangeId: acc.latestRetainedExchangeId,
        latestBotId: acc.latestBotId,
      })
    }

    toolRows.sort(
      (a, b) =>
        b.calls - a.calls ||
        b.offeredTurns - a.offeredTurns ||
        a.displayName.localeCompare(b.displayName),
    )

    const offeredNotCalledInRange = toolRows
      .filter((r) => r.offeredTurns > 0 && r.calls === 0)
      .sort((a, b) => b.offeredTurns - a.offeredTurns || a.displayName.localeCompare(b.displayName))
    const offeredNeverCalledAllTime = offeredNotCalledInRange.filter((r) => r.neverCalledAllTime)
    const notOfferedInRange = toolRows
      .filter((r) => r.notOfferedInRange)
      .sort((a, b) => a.category.localeCompare(b.category) || a.displayName.localeCompare(b.displayName))
    const neverCalledAllTime = toolRows
      .filter((r) => r.neverCalledAllTime)
      .sort((a, b) => b.offeredTurns - a.offeredTurns || a.displayName.localeCompare(b.displayName))

    const sortedAllDurs = allDurations.slice().sort((a, b) => a - b)
    const turnCount = turnIdsInRange.size
    const kpis: BotToolsMetricsKpiSummary = {
      totalCalls,
      distinctToolsUsed,
      distinctToolsOffered,
      turnCount,
      callsPerTurn: turnCount > 0 ? totalCalls / turnCount : null,
      okCount,
      errorCount,
      deniedCount,
      blockedCount,
      abortedCount,
      errorRate: totalCalls > 0 ? errorCount / totalCalls : null,
      deniedRate: totalCalls > 0 ? deniedCount / totalCalls : null,
      errorDeniedRate: totalCalls > 0 ? (errorCount + deniedCount) / totalCalls : null,
      avgDurationMs: totalCalls > 0 ? totalDurationSum / totalCalls : null,
      p95DurationMs: computePercentile(sortedAllDurs, 0.95),
      offeredNeverCalledCount: offeredNeverCalledAllTime.length,
      offeredNotCalledInRangeCount: offeredNotCalledInRange.length,
      notOfferedCount: notOfferedInRange.length,
      allTimeNeverCalledCount: neverCalledAllTime.length,
      usedRollups,
    }

    return {
      kpis,
      tools: toolRows,
      unused: {
        offeredNotCalledInRange,
        offeredNeverCalledAllTime,
        notOfferedInRange,
        neverCalledAllTime,
      },
      categories: [...allCategories].sort(),
    }
  }

  function queryToolsTimeSeries(
    filter: BotToolsMetricsQuery,
    resolvedBucket: BotMetricsResolvedTimeBucket,
    groupBy: BotToolSeriesGroupBy,
  ): BotToolsTimeSeriesBucket[] {
    const fromMs = Math.floor(filter.from)
    const toMs = Math.floor(filter.to)
    const rollupGran: 'hour' | 'day' = resolvedBucket === 'hour' ? 'hour' : 'day'
    const split = resolveTableRawSplit('bot_tool_call_metrics', fromMs, toMs, rollupGran)

    const buckets = new Map<
      number,
      {
        bucketStart: number
        callCount: number
        okCount: number
        errorCount: number
        deniedCount: number
        blockedCount: number
        abortedCount: number
        segments: Map<string, BotToolsTimeSeriesSegment>
      }
    >()

    const addSample = (sample: {
      at: number
      segKey: string
      segLabel: string
      callCount: number
      okCount: number
      errorCount: number
      deniedCount: number
      blockedCount: number
      abortedCount: number
    }) => {
      if (sample.callCount <= 0) return
      const bStart = floorToTimeBucket(sample.at, resolvedBucket)
      let b = buckets.get(bStart)
      if (!b) {
        b = {
          bucketStart: bStart,
          callCount: 0,
          okCount: 0,
          errorCount: 0,
          deniedCount: 0,
          blockedCount: 0,
          abortedCount: 0,
          segments: new Map(),
        }
        buckets.set(bStart, b)
      }
      b.callCount += sample.callCount
      b.okCount += sample.okCount
      b.errorCount += sample.errorCount
      b.deniedCount += sample.deniedCount
      b.blockedCount += sample.blockedCount
      b.abortedCount += sample.abortedCount

      let seg = b.segments.get(sample.segKey)
      if (!seg) {
        seg = {
          key: sample.segKey,
          label: sample.segLabel,
          callCount: 0,
          okCount: 0,
          errorCount: 0,
          deniedCount: 0,
          blockedCount: 0,
          abortedCount: 0,
        }
        b.segments.set(sample.segKey, seg)
      }
      seg.callCount += sample.callCount
      seg.okCount += sample.okCount
      seg.errorCount += sample.errorCount
      seg.deniedCount += sample.deniedCount
      seg.blockedCount += sample.blockedCount
      seg.abortedCount += sample.abortedCount
    }

    if (split.rawFrom <= toMs) {
      const { clause, params } = buildCommonWhere(filter, 'tc', 'created_at', split.rawFrom, toMs, {
        includeToolFilters: true,
      })
      const rows = db
        .prepare(
          `SELECT
             tc.created_at, tc.tool_name, tc.category, tc.bot_id, tc.bot_name,
             b.name AS resolved_bot_name, tc.status
           FROM bot_tool_call_metrics tc
           LEFT JOIN bots b ON b.id = tc.bot_id
           WHERE ${clause}
           ORDER BY tc.created_at ASC`,
        )
        .all(...params)

      for (const row of rows) {
        const st = cleanStr(row.status)
        let segKey: string
        let segLabel: string
        if (groupBy === 'tool') {
          const tn = cleanStr(row.tool_name) || 'unknown'
          segKey = tn
          segLabel = formatMetricToolDisplayName(tn).displayName
        } else if (groupBy === 'category') {
          segKey = cleanStr(row.category) || 'unknown'
          segLabel = segKey
        } else if (groupBy === 'bot') {
          const id = cleanStr(row.bot_id) || 'unknown'
          segKey = id
          segLabel = cleanStr(row.resolved_bot_name) || cleanStr(row.bot_name) || id
        } else {
          segKey = st || 'ok'
          segLabel = segKey
        }
        addSample({
          at: num(row.created_at),
          segKey,
          segLabel,
          callCount: 1,
          okCount: st === 'ok' ? 1 : 0,
          errorCount: st === 'error' ? 1 : 0,
          deniedCount: st === 'denied' ? 1 : 0,
          blockedCount: st === 'blocked' ? 1 : 0,
          abortedCount: st === 'aborted' ? 1 : 0,
        })
      }
    }

    if (split.useRollupsBeforeRaw && fromMs < split.rollupToExclusive) {
      const bucketFrom = rollupGran === 'hour' ? floorToHourBucket(fromMs) : floorToDayBucket(fromMs)
      const { clause, params } = buildCommonWhere(filter, 'r', 'bucket_start', bucketFrom, split.rollupToExclusive, {
        isRollup: true,
        includeToolFilters: true,
      })
      const rows = db
        .prepare(
          `SELECT
             r.bucket_start, r.tool_name, r.category, r.bot_id, r.bot_name,
             b.name AS resolved_bot_name,
             r.call_count, r.ok_count, r.error_count, r.denied_count, r.blocked_count, r.aborted_count
           FROM bot_tool_metrics_rollups r
           LEFT JOIN bots b ON b.id = r.bot_id
           WHERE r.granularity = ? AND r.call_count > 0 AND ${clause}
           ORDER BY r.bucket_start ASC`,
        )
        .all(rollupGran, ...params)

      for (const row of rows) {
        const at = num(row.bucket_start)
        if (groupBy === 'outcome') {
          const pairs: Array<[BotToolCallStatus, number]> = [
            ['ok', num(row.ok_count)],
            ['error', num(row.error_count)],
            ['denied', num(row.denied_count)],
            ['blocked', num(row.blocked_count)],
            ['aborted', num(row.aborted_count)],
          ]
          for (const [st, cnt] of pairs) {
            if (cnt <= 0) continue
            addSample({
              at,
              segKey: st,
              segLabel: st,
              callCount: cnt,
              okCount: st === 'ok' ? cnt : 0,
              errorCount: st === 'error' ? cnt : 0,
              deniedCount: st === 'denied' ? cnt : 0,
              blockedCount: st === 'blocked' ? cnt : 0,
              abortedCount: st === 'aborted' ? cnt : 0,
            })
          }
          continue
        }
        let segKey: string
        let segLabel: string
        if (groupBy === 'tool') {
          const tn = cleanStr(row.tool_name) || 'unknown'
          segKey = tn
          segLabel = formatMetricToolDisplayName(tn).displayName
        } else if (groupBy === 'category') {
          segKey = cleanStr(row.category) || 'unknown'
          segLabel = segKey
        } else {
          const id = cleanStr(row.bot_id) || 'unknown'
          segKey = id
          segLabel = cleanStr(row.resolved_bot_name) || cleanStr(row.bot_name) || id
        }
        addSample({
          at,
          segKey,
          segLabel,
          callCount: num(row.call_count),
          okCount: num(row.ok_count),
          errorCount: num(row.error_count),
          deniedCount: num(row.denied_count),
          blockedCount: num(row.blocked_count),
          abortedCount: num(row.aborted_count),
        })
      }
    }

    return [...buckets.values()]
      .sort((a, b) => a.bucketStart - b.bucketStart)
      .map((b) => ({
        bucketStart: b.bucketStart,
        callCount: b.callCount,
        okCount: b.okCount,
        errorCount: b.errorCount,
        deniedCount: b.deniedCount,
        blockedCount: b.blockedCount,
        abortedCount: b.abortedCount,
        segments: [...b.segments.values()].sort(
          (a, c) => c.callCount - a.callCount || a.label.localeCompare(c.label),
        ),
      }))
  }

  // ==========================================================================
  // Skills Analytics Queries
  // ==========================================================================

  interface SavedSkillInfo {
    targetKey: string
    skillSource: BotSkillMetricSource
    skillRefId: string | null
    sourceLabel: string | null
    relativePath: string | null
    id: number | null
    name: string
    botId: string | null
    botName: string | null
    missing: boolean
  }

  function loadCurrentSavedSkills(botIds?: readonly string[]): Map<string, SavedSkillInfo> {
    const map = new Map<string, SavedSkillInfo>()

    // 1. Bot-local skills
    const conds = ["k.kind = 'skill'"]
    const params: Array<string | number> = []
    const cleanBotIds =
      botIds && botIds.length > 0 ? [...new Set(botIds.map((id) => id.trim()).filter(Boolean))] : []
    if (cleanBotIds.length > 0) {
      conds.push(`k.bot_id IN (${cleanBotIds.map(() => '?').join(', ')})`)
      params.push(...cleanBotIds)
    }
    const localRows = db
      .prepare(
        `SELECT k.id, k.name, k.bot_id, COALESCE(NULLIF(b.name, ''), k.bot_id) AS bot_name
         FROM bot_knowledge k
         LEFT JOIN bots b ON b.id = k.bot_id
         WHERE ${conds.join(' AND ')}
         ORDER BY k.updated_at DESC, k.id DESC`,
      )
      .all(...params)

    for (const row of localRows) {
      const id = num(row.id)
      if (id <= 0) continue
      const targetKey = `id:${id}`
      map.set(targetKey, {
        targetKey,
        skillSource: 'local',
        skillRefId: null,
        sourceLabel: null,
        relativePath: null,
        id,
        name: cleanStr(row.name) || `skill-${id}`,
        botId: cleanStr(row.bot_id),
        botName: cleanStr(row.bot_name) || cleanStr(row.bot_id),
        missing: false,
      })
    }

    // 2. Profile Skill Library managed skills (included in filtered bots, or all profile library skills when unfiltered)
    const hasProfileSkills = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profile_skills'").get(),
    )
    if (hasProfileSkills) {
      const libRows = db.prepare('SELECT id, name, include_in_all_bots FROM profile_skills ORDER BY updated_at DESC, id DESC').all()
      let includedLibIds: Set<string> | null = null
      if (cleanBotIds.length > 0) {
        includedLibIds = new Set<string>()
        const incRows = db
          .prepare(
            `SELECT bot_id, skill_ref_id, mode FROM bot_skill_inclusions
             WHERE skill_source = 'library' AND bot_id IN (${cleanBotIds.map(() => '?').join(', ')})`,
          )
          .all(...cleanBotIds)
        const modeBySkillAndBot = new Map<string, string>()
        for (const r of incRows) modeBySkillAndBot.set(`${String(r.skill_ref_id)}:${String(r.bot_id)}`, String(r.mode))
        for (const lib of libRows) {
          const refId = String(lib.id)
          const incAll = num(lib.include_in_all_bots) === 1
          const effectiveForAny = cleanBotIds.some((bid) => {
            const m = modeBySkillAndBot.get(`${refId}:${bid}`) ?? 'inherit'
            return m === 'include' || (m === 'inherit' && incAll)
          })
          if (effectiveForAny) includedLibIds.add(refId)
        }
      }
      for (const lib of libRows) {
        const refId = String(lib.id)
        if (includedLibIds && !includedLibIds.has(refId)) continue
        const targetKey = `library:${refId}`
        map.set(targetKey, {
          targetKey,
          skillSource: 'library',
          skillRefId: refId,
          sourceLabel: 'Skill Library',
          relativePath: null,
          id: null,
          name: cleanStr(lib.name) || `library:${refId}`,
          botId: null,
          botName: null,
          missing: false,
        })
      }

      // 3. External folder skills (only those effectively included in at least one bot, or matching filtered bots)
      const extRows = db
        .prepare(
          `SELECT e.id, e.name, e.relative_path, e.status, e.include_in_all_bots,
                  COALESCE(NULLIF(s.label, ''), e.source_id) AS source_label,
                  s.enabled AS source_enabled
           FROM profile_external_skills e
           LEFT JOIN profile_skill_sources s ON s.id = e.source_id`,
        )
        .all()
      if (extRows.length > 0) {
        const botIdsToCheck =
          cleanBotIds.length > 0
            ? cleanBotIds
            : (db.prepare('SELECT id FROM bots').all().map((r) => cleanStr(r.id)).filter(Boolean))
        const incRows = db
          .prepare("SELECT bot_id, skill_ref_id, mode FROM bot_skill_inclusions WHERE skill_source = 'external'")
          .all()
        const modeBySkillAndBot = new Map<string, string>()
        for (const r of incRows) modeBySkillAndBot.set(`${String(r.skill_ref_id)}:${String(r.bot_id)}`, String(r.mode))
        for (const ext of extRows) {
          const refId = cleanStr(ext.id)
          if (!refId) continue
          const sourceEnabled = num(ext.source_enabled) === 1
          const extStatus = cleanStr(ext.status)
          // Exclude disabled sources and invalid bundles from active saved counts (Issue #182 TR-14).
          if (!sourceEnabled || extStatus === 'invalid') continue
          const incAll = num(ext.include_in_all_bots) === 1
          const effectiveForAny = botIdsToCheck.some((bid) => {
            const m = modeBySkillAndBot.get(`${refId}:${bid}`) ?? 'inherit'
            return m === 'include' || (m === 'inherit' && incAll)
          })
          if (!effectiveForAny) continue
          const targetKey = `external:${refId}`
          map.set(targetKey, {
            targetKey,
            skillSource: 'external',
            skillRefId: refId,
            sourceLabel: cleanStr(ext.source_label) || 'External',
            relativePath: nullableStr(ext.relative_path),
            id: null,
            name: cleanStr(ext.name) || cleanStr(ext.relative_path) || refId,
            botId: null,
            botName: null,
            missing: extStatus === 'missing',
          })
        }
      }
    }

    return map
  }

  /**
   * Full profile existence map across all local, managed library, and external skills
   * (unfiltered by bot inclusion) so historical metrics for still-existing but unlinked
   * or disabled-source skills are never mislabeled as `deleted: true` and keep live names/status.
   */
  function loadAllExistingSkillsLookup(): Map<string, SavedSkillInfo> {
    const map = new Map<string, SavedSkillInfo>()
    const localRows = db
      .prepare(
        `SELECT k.id, k.bot_id, k.name, b.name AS bot_name
         FROM bot_knowledge k
         LEFT JOIN bots b ON b.id = k.bot_id
         WHERE k.kind = 'skill'`,
      )
      .all()
    for (const r of localRows) {
      const id = num(r.id)
      const botId = cleanStr(r.bot_id)
      if (!id || !botId) continue
      const targetKey = `id:${id}`
      map.set(targetKey, {
        targetKey,
        skillSource: 'local',
        skillRefId: null,
        sourceLabel: null,
        relativePath: null,
        id,
        name: cleanStr(r.name) || `skill-${id}`,
        botId,
        botName: cleanStr(r.bot_name) || botId,
        missing: false,
      })
    }

    const hasProfileSkills = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profile_skills'").get(),
    )
    if (hasProfileSkills) {
      const libRows = db.prepare('SELECT id, name FROM profile_skills').all()
      for (const lib of libRows) {
        const refId = String(lib.id)
        const targetKey = `library:${refId}`
        map.set(targetKey, {
          targetKey,
          skillSource: 'library',
          skillRefId: refId,
          sourceLabel: 'Skill Library',
          relativePath: null,
          id: null,
          name: cleanStr(lib.name) || `library:${refId}`,
          botId: null,
          botName: null,
          missing: false,
        })
      }

      const extRows = db
        .prepare(
          `SELECT e.id, e.name, e.relative_path, e.status,
                  COALESCE(NULLIF(s.label, ''), e.source_id) AS source_label
           FROM profile_external_skills e
           LEFT JOIN profile_skill_sources s ON s.id = e.source_id`,
        )
        .all()
      for (const ext of extRows) {
        const refId = cleanStr(ext.id)
        if (!refId) continue
        const targetKey = `external:${refId}`
        map.set(targetKey, {
          targetKey,
          skillSource: 'external',
          skillRefId: refId,
          sourceLabel: cleanStr(ext.source_label) || 'External',
          relativePath: nullableStr(ext.relative_path),
          id: null,
          name: cleanStr(ext.name) || cleanStr(ext.relative_path) || refId,
          botId: null,
          botName: null,
          missing: cleanStr(ext.status) === 'missing',
        })
      }
    }

    return map
  }

  interface SkillRangeComputed {
    kpis: BotSkillsMetricsKpiSummary
    skills: BotSkillsMetricsSkillRow[]
    unresolvedTargets: BotSkillsUnresolvedTargetRow[]
  }

  function computeSkillsForRange(filter: BotSkillsMetricsQuery): SkillRangeComputed {
    const fromMs = Math.floor(filter.from)
    const toMs = Math.floor(filter.to)
    const rollupGran: 'hour' | 'day' = toMs - fromMs <= 7 * 24 * 60 * 60 * 1_000 ? 'hour' : 'day'
    const split = resolveTableRawSplit('bot_skill_usage_metrics', fromMs, toMs, rollupGran)

    const savedSkills = loadCurrentSavedSkills(filter.botIds)
    const allExistingSkills = loadAllExistingSkillsLookup()

    interface ScriptAcc {
      scriptName: string
      runs: number
      okCount: number
      errorCount: number
      timedOutCount: number
      blockedCount: number
      abortedCount: number
      durationSum: number
    }

    interface SkillAcc {
      targetKey: string
      skillSource: BotSkillMetricSource
      skillRefId: string | null
      sourceLabel: string | null
      relativePath: string | null
      skillId: number | null
      skillName: string
      skillNameUpdatedAt: number
      botId: string | null
      botName: string | null
      deleted: boolean
      missing: boolean
      lookups: number
      bots: Set<string>
      lastLookedUpAt: number | null
      allTimeLookups: number
      allTimeLastLookedUpAt: number | null
      scriptRuns: number
      scriptOkCount: number
      scriptErrorCount: number
      scriptTimedOutCount: number
      scriptBlockedCount: number
      scriptAbortedCount: number
      scriptDurationSum: number
      lastScriptRunAt: number | null
      scripts: Map<string, ScriptAcc>
    }

    const bySkill = new Map<string, SkillAcc>()
    const unresolvedByKey = new Map<
      string,
      {
        targetKey: string
        skillSource: BotSkillMetricSource
        skillId: number | null
        skillName: string | null
        missCount: number
        bots: Set<string>
        lastMissedAt: number
      }
    >()

    // Seed all current saved skills (local + included library + included external) so never-looked-up skills are represented!
    for (const saved of savedSkills.values()) {
      bySkill.set(saved.targetKey, {
        targetKey: saved.targetKey,
        skillSource: saved.skillSource,
        skillRefId: saved.skillRefId,
        sourceLabel: saved.sourceLabel,
        relativePath: saved.relativePath,
        skillId: saved.id,
        skillName: saved.name,
        skillNameUpdatedAt: Number.MAX_SAFE_INTEGER,
        botId: saved.botId,
        botName: saved.botName,
        deleted: false,
        missing: saved.missing,
        lookups: 0,
        bots: new Set(),
        lastLookedUpAt: null,
        allTimeLookups: 0,
        allTimeLastLookedUpAt: null,
        scriptRuns: 0,
        scriptOkCount: 0,
        scriptErrorCount: 0,
        scriptTimedOutCount: 0,
        scriptBlockedCount: 0,
        scriptAbortedCount: 0,
        scriptDurationSum: 0,
        lastScriptRunAt: null,
        scripts: new Map(),
      })
    }

    const canonicalSkillKey = (
      targetKey: string,
      skillSource: BotSkillMetricSource,
      skillRefId: string | null,
      skillId: number | null,
    ): string => {
      if (targetKey.startsWith('library:') || targetKey.startsWith('external:') || targetKey.startsWith('id:')) {
        return targetKey
      }
      if (skillSource === 'library' && skillRefId) return `library:${skillRefId}`
      if (skillSource === 'external' && skillRefId) return `external:${skillRefId}`
      if (skillId && skillId > 0) return `id:${skillId}`
      return targetKey
    }

    const ensureResolvedSkill = (
      targetKey: string,
      skillSource: BotSkillMetricSource,
      skillRefId: string | null,
      sourceLabel: string | null,
      relativePath: string | null,
      skillId: number | null,
      snapshotName: string | null,
      botId: string | null,
      botName: string | null,
      sampleAt: number,
    ): SkillAcc => {
      const canonicalKey = canonicalSkillKey(targetKey, skillSource, skillRefId, skillId)
      const inferredSource: BotSkillMetricSource =
        canonicalKey.startsWith('library:')
          ? 'library'
          : canonicalKey.startsWith('external:')
            ? 'external'
            : isBotSkillMetricSource(skillSource)
              ? skillSource
              : 'local'
      let acc = bySkill.get(canonicalKey)
      if (!acc) {
        const current = savedSkills.get(canonicalKey) ?? allExistingSkills.get(canonicalKey)
        acc = {
          targetKey: canonicalKey,
          skillSource: current?.skillSource ?? inferredSource,
          skillRefId: current?.skillRefId ?? skillRefId,
          sourceLabel: current?.sourceLabel ?? sourceLabel,
          relativePath: current?.relativePath ?? relativePath,
          skillId: current?.id ?? (inferredSource === 'local' && skillId && skillId > 0 ? skillId : null),
          skillName: current?.name || snapshotName || (skillId ? `skill-${skillId}` : canonicalKey),
          skillNameUpdatedAt: current ? Number.MAX_SAFE_INTEGER : snapshotName ? sampleAt : -1,
          botId: current?.botId ?? (inferredSource === 'local' ? botId : null),
          botName: current?.botName ?? (inferredSource === 'local' ? botName : null),
          deleted: !current,
          missing: current?.missing ?? false,
          lookups: 0,
          bots: new Set(),
          lastLookedUpAt: null,
          allTimeLookups: 0,
          allTimeLastLookedUpAt: null,
          scriptRuns: 0,
          scriptOkCount: 0,
          scriptErrorCount: 0,
          scriptTimedOutCount: 0,
          scriptBlockedCount: 0,
          scriptAbortedCount: 0,
          scriptDurationSum: 0,
          lastScriptRunAt: null,
          scripts: new Map(),
        }
        bySkill.set(canonicalKey, acc)
      } else if (!savedSkills.has(canonicalKey) && !allExistingSkills.has(canonicalKey) && snapshotName && sampleAt >= acc.skillNameUpdatedAt) {
        acc.skillName = snapshotName
        acc.skillNameUpdatedAt = sampleAt
        if (!acc.sourceLabel && sourceLabel) acc.sourceLabel = sourceLabel
        if (!acc.relativePath && relativePath) acc.relativePath = relativePath
      }
      return acc
    }

    let totalLookups = 0
    let lookupHitCount = 0
    let lookupMissCount = 0
    let lookupErrorCount = 0
    let listSkillsCalls = 0
    let listSkillsFilteredCalls = 0
    let listSkillsRecentCalls = 0
    let scriptRuns = 0
    let scriptOkCount = 0
    let scriptErrorCount = 0
    let scriptTimedOutCount = 0
    let scriptBlockedCount = 0
    let scriptAbortedCount = 0
    let addSkillCalls = 0
    let removeSkillCalls = 0
    let usedRollups = false

    const applyUsageSample = (sample: {
      action: string
      targetKey: string
      skillSource: BotSkillMetricSource
      skillRefId: string | null
      sourceLabel: string | null
      relativePath: string | null
      skillId: number | null
      skillName: string | null
      resolved: boolean
      queryFiltered: number | null
      scriptName: string | null
      outcome: string
      count: number
      durationSum: number
      botId: string
      botName: string
      at: number
    }) => {
      if (sample.count <= 0) return

      if (sample.action === 'list_skills') {
        listSkillsCalls += sample.count
        if (sample.queryFiltered === 1) listSkillsFilteredCalls += sample.count
        else listSkillsRecentCalls += sample.count
        return
      }

      if (sample.action === 'add_skill') {
        addSkillCalls += sample.count
        return
      }
      if (sample.action === 'remove_skill') {
        removeSkillCalls += sample.count
        return
      }

      if (sample.action === 'get_skill') {
        totalLookups += sample.count
        if (sample.outcome === 'found' && sample.resolved) {
          lookupHitCount += sample.count
          const acc = ensureResolvedSkill(
            sample.targetKey,
            sample.skillSource,
            sample.skillRefId,
            sample.sourceLabel,
            sample.relativePath,
            sample.skillId,
            sample.skillName,
            sample.botId || null,
            sample.botName || null,
            sample.at,
          )
          acc.lookups += sample.count
          if (sample.botId) acc.bots.add(sample.botId)
          if (acc.lastLookedUpAt === null || sample.at > acc.lastLookedUpAt) {
            acc.lastLookedUpAt = sample.at
          }
        } else if (sample.outcome === 'not_found') {
          lookupMissCount += sample.count
          const key = sample.targetKey || (sample.skillName ? `miss:name:${sample.skillName.toLowerCase()}` : 'miss:unknown')
          let u = unresolvedByKey.get(key)
          if (!u) {
            u = {
              targetKey: key,
              skillSource: sample.skillSource,
              skillId: sample.skillId,
              skillName: sample.skillName,
              missCount: 0,
              bots: new Set(),
              lastMissedAt: sample.at,
            }
            unresolvedByKey.set(key, u)
          }
          u.missCount += sample.count
          if (sample.botId) u.bots.add(sample.botId)
          if (sample.at > u.lastMissedAt) u.lastMissedAt = sample.at
          if (!u.skillName && sample.skillName) u.skillName = sample.skillName
        } else {
          lookupErrorCount += sample.count
        }
        return
      }

      if (sample.action === 'run_skill_script') {
        scriptRuns += sample.count
        if (sample.outcome === 'ok') scriptOkCount += sample.count
        else if (sample.outcome === 'timedOut') scriptTimedOutCount += sample.count
        else if (sample.outcome === 'blocked' || sample.outcome === 'denied') scriptBlockedCount += sample.count
        else if (sample.outcome === 'aborted') scriptAbortedCount += sample.count
        else scriptErrorCount += sample.count

        const hasIdentity = Boolean(sample.skillId || sample.skillRefId || sample.targetKey.startsWith('library:') || sample.targetKey.startsWith('external:'))
        if (sample.resolved && hasIdentity) {
          const acc = ensureResolvedSkill(
            sample.targetKey,
            sample.skillSource,
            sample.skillRefId,
            sample.sourceLabel,
            sample.relativePath,
            sample.skillId,
            sample.skillName,
            sample.botId || null,
            sample.botName || null,
            sample.at,
          )
          acc.scriptRuns += sample.count
          acc.scriptDurationSum += sample.durationSum
          if (sample.outcome === 'ok') acc.scriptOkCount += sample.count
          else if (sample.outcome === 'timedOut') acc.scriptTimedOutCount += sample.count
          else if (sample.outcome === 'blocked' || sample.outcome === 'denied') acc.scriptBlockedCount += sample.count
          else if (sample.outcome === 'aborted') acc.scriptAbortedCount += sample.count
          else acc.scriptErrorCount += sample.count
          if (sample.botId) acc.bots.add(sample.botId)
          if (acc.lastScriptRunAt === null || sample.at > acc.lastScriptRunAt) {
            acc.lastScriptRunAt = sample.at
          }
          const sName = sample.scriptName || '(unknown script)'
          let sAcc = acc.scripts.get(sName)
          if (!sAcc) {
            sAcc = {
              scriptName: sName,
              runs: 0,
              okCount: 0,
              errorCount: 0,
              timedOutCount: 0,
              blockedCount: 0,
              abortedCount: 0,
              durationSum: 0,
            }
            acc.scripts.set(sName, sAcc)
          }
          sAcc.runs += sample.count
          sAcc.durationSum += sample.durationSum
          if (sample.outcome === 'ok') sAcc.okCount += sample.count
          else if (sample.outcome === 'timedOut') sAcc.timedOutCount += sample.count
          else if (sample.outcome === 'blocked' || sample.outcome === 'denied') sAcc.blockedCount += sample.count
          else if (sample.outcome === 'aborted') sAcc.abortedCount += sample.count
          else sAcc.errorCount += sample.count
        }
      }
    }

    // 1. Raw skill usage rows in [split.rawFrom, toMs]
    if (split.rawFrom <= toMs) {
      const { clause, params } = buildCommonWhere(filter, 's', 'created_at', split.rawFrom, toMs)
      const rows = db
        .prepare(
          `SELECT
             s.action, s.target_key, s.skill_source, s.skill_ref_id, s.source_label, s.relative_path,
             s.skill_id, s.skill_name, s.resolved,
             s.query_filtered, s.script_name, s.outcome, s.duration_ms,
             s.bot_id, COALESCE(NULLIF(b.name, ''), NULLIF(s.bot_name, ''), s.bot_id) AS resolved_bot_name,
             s.created_at
           FROM bot_skill_usage_metrics s
           LEFT JOIN bots b ON b.id = s.bot_id
           WHERE ${clause}
           ORDER BY s.created_at ASC`,
        )
        .all(...params)

      for (const row of rows) {
        const rawSrc = cleanStr(row.skill_source)
        applyUsageSample({
          action: cleanStr(row.action),
          targetKey: cleanStr(row.target_key),
          skillSource: isBotSkillMetricSource(rawSrc) ? rawSrc : 'local',
          skillRefId: nullableStr(row.skill_ref_id),
          sourceLabel: nullableStr(row.source_label),
          relativePath: nullableStr(row.relative_path),
          skillId: nullableNum(row.skill_id),
          skillName: nullableStr(row.skill_name),
          resolved: num(row.resolved) !== 0,
          queryFiltered: nullableNum(row.query_filtered),
          scriptName: nullableStr(row.script_name),
          outcome: cleanStr(row.outcome),
          count: 1,
          durationSum: Math.max(0, num(row.duration_ms)),
          botId: cleanStr(row.bot_id),
          botName: cleanStr(row.resolved_bot_name),
          at: num(row.created_at),
        })
      }
    }

    // 2. Rollup skill usage rows prior to raw window
    if (split.useRollupsBeforeRaw && fromMs < split.rollupToExclusive) {
      const bucketFrom = rollupGran === 'hour' ? floorToHourBucket(fromMs) : floorToDayBucket(fromMs)
      const { clause, params } = buildCommonWhere(filter, 'r', 'bucket_start', bucketFrom, split.rollupToExclusive, {
        isRollup: true,
      })
      const rows = db
        .prepare(
          `SELECT
             r.action, r.target_key, r.skill_source, r.skill_ref_id, r.source_label, r.relative_path,
             r.skill_id, r.skill_name, r.resolved,
             r.query_filtered, r.script_name, r.outcome,
             r.bot_id, COALESCE(NULLIF(b.name, ''), NULLIF(r.bot_name, ''), r.bot_id) AS resolved_bot_name,
             SUM(r.event_count) AS event_count,
             SUM(r.duration_ms_sum) AS duration_ms_sum,
             MAX(r.last_used_at) AS last_used_at
           FROM bot_skill_metrics_rollups r
           LEFT JOIN bots b ON b.id = r.bot_id
           WHERE r.granularity = ? AND ${clause}
           GROUP BY r.action, r.target_key, r.skill_source, r.skill_ref_id, r.source_label, r.relative_path, r.skill_id, r.skill_name, r.resolved, r.query_filtered, r.script_name, r.outcome, r.bot_id
           ORDER BY last_used_at ASC`,
        )
        .all(rollupGran, ...params)

      for (const row of rows) {
        const cnt = num(row.event_count)
        if (cnt <= 0) continue
        usedRollups = true
        const sid = num(row.skill_id)
        const qf = num(row.query_filtered)
        const rawSrc = cleanStr(row.skill_source)
        applyUsageSample({
          action: cleanStr(row.action),
          targetKey: cleanStr(row.target_key),
          skillSource: isBotSkillMetricSource(rawSrc) ? rawSrc : 'local',
          skillRefId: nullableStr(row.skill_ref_id),
          sourceLabel: nullableStr(row.source_label),
          relativePath: nullableStr(row.relative_path),
          skillId: sid > 0 ? sid : null,
          skillName: nullableStr(row.skill_name),
          resolved: num(row.resolved) !== 0,
          queryFiltered: qf >= 0 ? qf : null,
          scriptName: nullableStr(row.script_name),
          outcome: cleanStr(row.outcome),
          count: cnt,
          durationSum: num(row.duration_ms_sum),
          botId: cleanStr(row.bot_id),
          botName: cleanStr(row.resolved_bot_name),
          at: num(row.last_used_at),
        })
      }
    }

    // 3. All-time lookup counts for resolved skills (both rollups and raw) so
    //    we accurately distinguish "never looked up" vs "not looked up in period".
    const botConds: string[] = []
    const botParams: Array<string | number> = []
    if (filter.botIds && filter.botIds.length > 0) {
      const cleanIds = [...new Set(filter.botIds.map((id) => id.trim()).filter(Boolean))]
      if (cleanIds.length > 0) {
        botConds.push(`bot_id IN (${cleanIds.map(() => '?').join(', ')})`)
        botParams.push(...cleanIds)
      }
    }
    const botSuffix = botConds.length > 0 ? ` AND ${botConds.join(' AND ')}` : ''

    const allTimeRollupLookups = db
      .prepare(
        `SELECT
           target_key, skill_id, MAX(skill_name) AS skill_name,
           SUM(event_count) AS total_lookups,
           MAX(last_used_at) AS last_used_at
         FROM bot_skill_metrics_rollups
         WHERE granularity = 'day' AND action = 'get_skill' AND outcome = 'found' AND resolved = 1${botSuffix}
         GROUP BY target_key`,
      )
      .all(...botParams)

    for (const row of allTimeRollupLookups) {
      const tk = cleanStr(row.target_key)
      const sid = num(row.skill_id)
      const key = tk.startsWith('library:') || tk.startsWith('external:') || tk.startsWith('id:')
        ? tk
        : sid > 0
          ? `id:${sid}`
          : tk
      const existing = bySkill.get(key)
      if (existing) {
        const cnt = num(row.total_lookups)
        if (cnt > existing.allTimeLookups) existing.allTimeLookups = cnt
        const last = num(row.last_used_at)
        if (last > 0 && (existing.allTimeLastLookedUpAt === null || last > existing.allTimeLastLookedUpAt)) {
          existing.allTimeLastLookedUpAt = last
        }
      }
    }

    const allTimeRawLookups = db
      .prepare(
        `SELECT
           target_key, skill_id,
           COUNT(*) AS total_lookups,
           MAX(created_at) AS last_used_at
         FROM bot_skill_usage_metrics
         WHERE action = 'get_skill' AND outcome = 'found' AND resolved = 1${botSuffix}
         GROUP BY target_key`,
      )
      .all(...botParams)

    for (const row of allTimeRawLookups) {
      const tk = cleanStr(row.target_key)
      const sid = nullableNum(row.skill_id)
      const key = tk.startsWith('library:') || tk.startsWith('external:') || tk.startsWith('id:')
        ? tk
        : sid && sid > 0
          ? `id:${sid}`
          : tk
      const existing = bySkill.get(key)
      if (existing) {
        const cnt = num(row.total_lookups)
        if (cnt > existing.allTimeLookups) existing.allTimeLookups = cnt
        const last = num(row.last_used_at)
        if (last > 0 && (existing.allTimeLastLookedUpAt === null || last > existing.allTimeLastLookedUpAt)) {
          existing.allTimeLastLookedUpAt = last
        }
      }
    }

    const skillRows: BotSkillsMetricsSkillRow[] = []
    let uniqueSkillsLookedUp = 0
    let savedSkillsNeverLookedUpCount = 0
    let savedSkillsNotLookedUpInRangeCount = 0

    for (const acc of bySkill.values()) {
      const effectiveAllTime = Math.max(acc.allTimeLookups, acc.lookups)
      const effectiveAllTimeLast =
        acc.allTimeLastLookedUpAt !== null && acc.lastLookedUpAt !== null
          ? Math.max(acc.allTimeLastLookedUpAt, acc.lastLookedUpAt)
          : (acc.lastLookedUpAt ?? acc.allTimeLastLookedUpAt)
      const neverLookedUp = effectiveAllTime === 0
      const notLookedUpInPeriod = acc.lookups === 0

      if (acc.lookups > 0) uniqueSkillsLookedUp += 1
      if (!acc.deleted) {
        if (neverLookedUp) savedSkillsNeverLookedUpCount += 1
        if (notLookedUpInPeriod) savedSkillsNotLookedUpInRangeCount += 1
      }

      const scripts: BotSkillsScriptBreakdownRow[] = [...acc.scripts.values()]
        .map((s) => ({
          scriptName: s.scriptName,
          runs: s.runs,
          okCount: s.okCount,
          errorCount: s.errorCount,
          timedOutCount: s.timedOutCount,
          blockedCount: s.blockedCount,
          abortedCount: s.abortedCount,
          avgDurationMs: s.runs > 0 ? s.durationSum / s.runs : null,
        }))
        .sort((a, b) => b.runs - a.runs || a.scriptName.localeCompare(b.scriptName))

      skillRows.push({
        targetKey: acc.targetKey,
        skillSource: acc.skillSource,
        skillRefId: acc.skillRefId,
        sourceLabel: acc.sourceLabel,
        relativePath: acc.relativePath,
        skillId: acc.skillId,
        skillName: acc.skillName,
        botId: acc.botId,
        botName: acc.botName,
        deleted: acc.deleted,
        ...(acc.missing ? { missing: true } : {}),
        lookups: acc.lookups,
        uniqueBots: acc.bots.size,
        lastLookedUpAt: acc.lastLookedUpAt,
        allTimeLookups: effectiveAllTime,
        allTimeLastLookedUpAt: effectiveAllTimeLast,
        scriptRuns: acc.scriptRuns,
        scriptOkCount: acc.scriptOkCount,
        scriptErrorCount: acc.scriptErrorCount,
        scriptTimedOutCount: acc.scriptTimedOutCount,
        scriptBlockedCount: acc.scriptBlockedCount,
        scriptAbortedCount: acc.scriptAbortedCount,
        avgScriptDurationMs: acc.scriptRuns > 0 ? acc.scriptDurationSum / acc.scriptRuns : null,
        lastScriptRunAt: acc.lastScriptRunAt,
        neverLookedUp,
        notLookedUpInPeriod,
        scripts,
      })
    }

    skillRows.sort(
      (a, b) =>
        b.lookups + b.scriptRuns - (a.lookups + a.scriptRuns) ||
        b.lookups - a.lookups ||
        a.skillName.localeCompare(b.skillName),
    )

    const unresolvedTargets: BotSkillsUnresolvedTargetRow[] = [...unresolvedByKey.values()]
      .map((u) => ({
        targetKey: u.targetKey,
        skillSource: u.skillSource,
        targetLabel: u.skillName || (u.skillId !== null ? `#${u.skillId}` : u.targetKey),
        skillId: u.skillId,
        skillName: u.skillName,
        missCount: u.missCount,
        uniqueBots: u.bots.size,
        lastMissedAt: u.lastMissedAt,
      }))
      .sort((a, b) => b.missCount - a.missCount || b.lastMissedAt - a.lastMissedAt)

    const hitMissTotal = lookupHitCount + lookupMissCount
    const kpis: BotSkillsMetricsKpiSummary = {
      totalLookups,
      lookupHitCount,
      lookupMissCount,
      lookupErrorCount,
      lookupHitRate: hitMissTotal > 0 ? lookupHitCount / hitMissTotal : null,
      listSkillsCalls,
      listSkillsFilteredCalls,
      listSkillsRecentCalls,
      uniqueSkillsLookedUp,
      scriptRuns,
      scriptOkCount,
      scriptErrorCount,
      scriptTimedOutCount,
      scriptBlockedCount,
      scriptAbortedCount,
      skillManagementCalls: addSkillCalls + removeSkillCalls,
      addSkillCalls,
      removeSkillCalls,
      savedSkillCount: savedSkills.size,
      savedSkillsNeverLookedUpCount,
      savedSkillsNotLookedUpInRangeCount,
      unresolvedTargetCount: unresolvedTargets.length,
      usedRollups,
    }

    return { kpis, skills: skillRows, unresolvedTargets }
  }

  function querySkillsTimeSeries(
    filter: BotSkillsMetricsQuery,
    resolvedBucket: BotMetricsResolvedTimeBucket,
    groupBy: BotSkillSeriesGroupBy,
  ): BotSkillsTimeSeriesBucket[] {
    const fromMs = Math.floor(filter.from)
    const toMs = Math.floor(filter.to)
    const rollupGran: 'hour' | 'day' = resolvedBucket === 'hour' ? 'hour' : 'day'
    const split = resolveTableRawSplit('bot_skill_usage_metrics', fromMs, toMs, rollupGran)
    const allExistingSkills = loadAllExistingSkillsLookup()

    const buckets = new Map<
      number,
      {
        bucketStart: number
        lookupCount: number
        lookupHitCount: number
        lookupMissCount: number
        listSkillsCount: number
        scriptRunCount: number
        totalCount: number
        segments: Map<string, BotSkillsTimeSeriesSegment>
      }
    >()

    const addSample = (sample: {
      at: number
      action: string
      outcome: string
      skillId: number | null
      skillName: string | null
      targetKey: string
      botId: string
      botName: string
      count: number
    }) => {
      if (sample.count <= 0) return
      // Time series charts lookups (`get_skill`), `list_skills`, and script runs (`run_skill_script`)
      if (sample.action !== 'get_skill' && sample.action !== 'run_skill_script' && sample.action !== 'list_skills') {
        return
      }
      const bStart = floorToTimeBucket(sample.at, resolvedBucket)
      let b = buckets.get(bStart)
      if (!b) {
        b = {
          bucketStart: bStart,
          lookupCount: 0,
          lookupHitCount: 0,
          lookupMissCount: 0,
          listSkillsCount: 0,
          scriptRunCount: 0,
          totalCount: 0,
          segments: new Map(),
        }
        buckets.set(bStart, b)
      }

      const isLookup = sample.action === 'get_skill'
      const isScript = sample.action === 'run_skill_script'
      const isList = sample.action === 'list_skills'
      if (isLookup) {
        b.lookupCount += sample.count
        if (sample.outcome === 'found') b.lookupHitCount += sample.count
        else if (sample.outcome === 'not_found') b.lookupMissCount += sample.count
      } else if (isScript) {
        b.scriptRunCount += sample.count
      } else if (isList) {
        b.listSkillsCount += sample.count
      }

      // Only lookups & script runs contribute to stacked skill/bot/outcome series segments
      if (!isLookup && !isScript) return
      b.totalCount += sample.count

      let segKey: string
      let segLabel: string
      if (groupBy === 'skill') {
        const lookupKey =
          sample.targetKey.startsWith('library:') || sample.targetKey.startsWith('external:') || sample.targetKey.startsWith('id:')
            ? sample.targetKey
            : sample.skillId
              ? `id:${sample.skillId}`
              : sample.targetKey
        if (lookupKey && allExistingSkills.has(lookupKey)) {
          segKey = lookupKey
          segLabel = allExistingSkills.get(lookupKey)!.name
        } else {
          segKey = sample.targetKey || 'unknown'
          segLabel = sample.skillName || (sample.skillId ? `#${sample.skillId}` : 'Unresolved')
        }
      } else if (groupBy === 'bot') {
        segKey = sample.botId || 'unknown'
        segLabel = sample.botName || segKey
      } else {
        segKey = sample.outcome || 'ok'
        segLabel = segKey
      }

      let seg = b.segments.get(segKey)
      if (!seg) {
        seg = {
          key: segKey,
          label: segLabel,
          lookupCount: 0,
          scriptRunCount: 0,
          totalCount: 0,
        }
        b.segments.set(segKey, seg)
      }
      if (isLookup) seg.lookupCount += sample.count
      if (isScript) seg.scriptRunCount += sample.count
      seg.totalCount += sample.count
    }

    if (split.rawFrom <= toMs) {
      const { clause, params } = buildCommonWhere(filter, 's', 'created_at', split.rawFrom, toMs)
      const rows = db
        .prepare(
          `SELECT
             s.created_at, s.action, s.outcome, s.skill_id, s.skill_name, s.target_key,
             s.bot_id, COALESCE(NULLIF(b.name, ''), NULLIF(s.bot_name, ''), s.bot_id) AS resolved_bot_name
           FROM bot_skill_usage_metrics s
           LEFT JOIN bots b ON b.id = s.bot_id
           WHERE ${clause}
           ORDER BY s.created_at ASC`,
        )
        .all(...params)

      for (const row of rows) {
        addSample({
          at: num(row.created_at),
          action: cleanStr(row.action),
          outcome: cleanStr(row.outcome),
          skillId: nullableNum(row.skill_id),
          skillName: nullableStr(row.skill_name),
          targetKey: cleanStr(row.target_key),
          botId: cleanStr(row.bot_id),
          botName: cleanStr(row.resolved_bot_name),
          count: 1,
        })
      }
    }

    if (split.useRollupsBeforeRaw && fromMs < split.rollupToExclusive) {
      const bucketFrom = rollupGran === 'hour' ? floorToHourBucket(fromMs) : floorToDayBucket(fromMs)
      const { clause, params } = buildCommonWhere(filter, 'r', 'bucket_start', bucketFrom, split.rollupToExclusive, {
        isRollup: true,
      })
      const rows = db
        .prepare(
          `SELECT
             r.bucket_start, r.action, r.outcome, r.skill_id, r.skill_name, r.target_key,
             r.bot_id, COALESCE(NULLIF(b.name, ''), NULLIF(r.bot_name, ''), r.bot_id) AS resolved_bot_name,
             r.event_count
           FROM bot_skill_metrics_rollups r
           LEFT JOIN bots b ON b.id = r.bot_id
           WHERE r.granularity = ? AND ${clause}
           ORDER BY r.bucket_start ASC`,
        )
        .all(rollupGran, ...params)

      for (const row of rows) {
        const sid = num(row.skill_id)
        addSample({
          at: num(row.bucket_start),
          action: cleanStr(row.action),
          outcome: cleanStr(row.outcome),
          skillId: sid > 0 ? sid : null,
          skillName: nullableStr(row.skill_name),
          targetKey: cleanStr(row.target_key),
          botId: cleanStr(row.bot_id),
          botName: cleanStr(row.resolved_bot_name),
          count: num(row.event_count),
        })
      }
    }

    return [...buckets.values()]
      .sort((a, b) => a.bucketStart - b.bucketStart)
      .map((b) => ({
        bucketStart: b.bucketStart,
        lookupCount: b.lookupCount,
        lookupHitCount: b.lookupHitCount,
        lookupMissCount: b.lookupMissCount,
        listSkillsCount: b.listSkillsCount,
        scriptRunCount: b.scriptRunCount,
        totalCount: b.totalCount,
        segments: [...b.segments.values()].sort(
          (a, c) => c.totalCount - a.totalCount || a.label.localeCompare(c.label),
        ),
      }))
  }

  return {
    recordToolCallMetric(input) {
      const callId = cleanStr(input.callId)
      const turnId = cleanStr(input.turnId)
      const traceId = cleanStr(input.traceId)
      const botId = cleanStr(input.botId)
      const toolName = normalizeMetricToolName(input.toolName)
      if (!callId || !turnId || !traceId || !botId || !toolName) {
        return { inserted: false }
      }
      const botName = cleanStr(input.botName) || botId
      const category = normalizeCategory(input.category)
      const source = normalizeSource(input.source)
      const mutInt = mutatingToInt(input.mutating)
      const mutRollup = mutInt === null ? -1 : mutInt
      const status: BotToolCallStatus = isBotToolCallStatus(input.status) ? input.status : 'error'
      const errorCategory = normalizeErrorCat(input.errorCategory)
      const createdAt = Math.floor(input.createdAt)
      const completedAt = Math.floor(input.completedAt ?? createdAt)
      const durationMs = Math.max(0, Math.round(Number.isFinite(input.durationMs) ? input.durationMs : 0))
      const exchangeId = nullableStr(input.exchangeId)
      const provider = nullableStr(input.provider)
      const model = nullableStr(input.model)
      const api = nullableStr(input.api)
      const reasoningLevel = nullableStr(input.reasoningLevel)
      const causeKind = input.causeKind ?? 'user_prompt'
      const triggerKind = input.triggerKind ?? 'user'
      const depth = Math.max(0, Math.floor(input.delegationDepth ?? 0))
      const parentBotId = nullableStr(input.parentBotId)

      return withTransaction(db, () => {
        const res = stmtInsertToolCallIgnore.run(
          callId,
          exchangeId,
          turnId,
          traceId,
          botId,
          botName,
          toolName,
          category,
          source,
          mutInt,
          status,
          errorCategory,
          durationMs,
          provider,
          model,
          api,
          reasoningLevel,
          causeKind,
          triggerKind,
          depth,
          parentBotId,
          createdAt,
          completedAt,
        )
        const inserted = Number(res.changes) > 0
        if (!inserted) return { inserted: false }

        const okCnt = status === 'ok' ? 1 : 0
        const errCnt = status === 'error' ? 1 : 0
        const deniedCnt = status === 'denied' ? 1 : 0
        const blockedCnt = status === 'blocked' ? 1 : 0
        const abortedCnt = status === 'aborted' ? 1 : 0

        for (const [gran, bucketStart] of [
          ['hour', floorToHourBucket(createdAt)],
          ['day', floorToDayBucket(createdAt)],
        ] as const) {
          stmtUpsertToolRollupCall.run(
            gran,
            bucketStart,
            botId,
            botName,
            toolName,
            category,
            source,
            mutRollup,
            provider ?? '',
            model ?? '',
            api ?? '',
            reasoningLevel ?? '',
            triggerKind,
            causeKind,
            depth,
            parentBotId ?? '',
            okCnt,
            errCnt,
            deniedCnt,
            blockedCnt,
            abortedCnt,
            durationMs,
            durationMs,
            createdAt,
            completedAt,
          )
        }
        return { inserted: true }
      })
    },

    recordTurnOfferedTools(input) {
      const turnId = cleanStr(input.turnId)
      const traceId = cleanStr(input.traceId)
      const botId = cleanStr(input.botId)
      if (!turnId || !traceId || !botId || !Array.isArray(input.tools) || input.tools.length === 0) {
        return { insertedCount: 0 }
      }
      const botName = cleanStr(input.botName) || botId
      const createdAt = Math.floor(input.createdAt)
      const provider = nullableStr(input.provider)
      const model = nullableStr(input.model)
      const api = nullableStr(input.api)
      const reasoningLevel = nullableStr(input.reasoningLevel)
      const causeKind = input.causeKind ?? 'user_prompt'
      const triggerKind = input.triggerKind ?? 'user'
      const depth = Math.max(0, Math.floor(input.delegationDepth ?? 0))
      const parentBotId = nullableStr(input.parentBotId)

      // Deduplicate, normalize, sort, and bound to BOT_METRICS_MAX_OFFERED_TOOLS_PER_TURN
      const deduped = new Map<string, { toolName: string; category: string; source: BotToolMetricSource; mutating: boolean | null }>()
      for (const item of input.tools) {
        const rawName = typeof item === 'string' ? item : item?.toolName
        const toolName = normalizeMetricToolName(rawName)
        if (!toolName || deduped.has(toolName)) continue
        const category = typeof item === 'string' ? 'unknown' : normalizeCategory(item.category)
        const source = typeof item === 'string' ? 'unknown' : normalizeSource(item.source)
        const mutating = typeof item === 'string' ? null : (item.mutating ?? null)
        deduped.set(toolName, { toolName, category, source, mutating })
      }
      const sorted = [...deduped.values()]
        .sort((a, b) => (a.toolName < b.toolName ? -1 : a.toolName > b.toolName ? 1 : 0))
        .slice(0, BOT_METRICS_MAX_OFFERED_TOOLS_PER_TURN)

      if (sorted.length === 0) return { insertedCount: 0 }

      return withTransaction(db, () => {
        let insertedCount = 0
        const hourBucket = floorToHourBucket(createdAt)
        const dayBucket = floorToDayBucket(createdAt)

        for (const item of sorted) {
          const mutInt = mutatingToInt(item.mutating)
          const mutRollup = mutInt === null ? -1 : mutInt
          const res = stmtInsertOfferedToolIgnore.run(
            turnId,
            item.toolName,
            traceId,
            botId,
            botName,
            item.category,
            item.source,
            mutInt,
            provider,
            model,
            api,
            reasoningLevel,
            causeKind,
            triggerKind,
            depth,
            parentBotId,
            createdAt,
          )
          if (Number(res.changes) > 0) {
            insertedCount += 1
            for (const [gran, bucketStart] of [
              ['hour', hourBucket],
              ['day', dayBucket],
            ] as const) {
              stmtUpsertToolRollupOffered.run(
                gran,
                bucketStart,
                botId,
                botName,
                item.toolName,
                item.category,
                item.source,
                mutRollup,
                provider ?? '',
                model ?? '',
                api ?? '',
                reasoningLevel ?? '',
                triggerKind,
                causeKind,
                depth,
                parentBotId ?? '',
                createdAt,
                createdAt,
              )
            }
          }
        }
        return { insertedCount }
      })
    },

    recordSkillUsageMetric(input) {
      const eventId = cleanStr(input.eventId)
      const turnId = cleanStr(input.turnId)
      const traceId = cleanStr(input.traceId)
      const botId = cleanStr(input.botId)
      if (!eventId || !turnId || !traceId || !botId || !isBotSkillUsageAction(input.action)) {
        return { inserted: false }
      }
      const outcome: BotSkillUsageOutcome = isBotSkillUsageOutcome(input.outcome) ? input.outcome : 'error'
      const botName = cleanStr(input.botName) || botId
      const skillSource: BotSkillMetricSource = isBotSkillMetricSource(input.skillSource)
        ? input.skillSource
        : 'local'
      const skillRefId = nullableStr(input.skillRefId)
      const sourceId = nullableStr(input.sourceId)
      const sourceLabel = nullableStr(input.sourceLabel)
      const relativePath = nullableStr(input.relativePath)
      const inclusionOrigin =
        input.inclusionOrigin === 'local' ||
        input.inclusionOrigin === 'explicit' ||
        input.inclusionOrigin === 'inherited'
          ? input.inclusionOrigin
          : null
      const skillId =
        typeof input.skillId === 'number' && Number.isInteger(input.skillId) && input.skillId > 0
          ? input.skillId
          : null
      const skillName = sanitizeSkillMetricName(input.skillName)
      const resolved = input.resolved === true ? 1 : 0
      const targetKey =
        cleanStr(input.targetKey) ||
        (resolved && skillSource === 'library' && skillRefId
          ? `library:${skillRefId}`
          : resolved && skillSource === 'external' && skillRefId
            ? `external:${skillRefId}`
            : resolved && skillId
              ? `id:${skillId}`
              : input.action === 'list_skills'
                ? 'catalog'
                : skillName
                  ? `miss:name:${skillName.toLowerCase()}`
                  : skillId
                    ? `miss:id:${skillId}`
                    : 'unknown')
      const queryFilteredInt = input.queryFiltered === true ? 1 : input.queryFiltered === false ? 0 : null
      const queryFilteredRollup = queryFilteredInt === null ? -1 : queryFilteredInt
      const scriptName = sanitizeSkillScriptFilename(input.scriptName)
      const scriptRuntime = nullableStr(input.scriptRuntime)
      const durationMs = Math.max(0, Math.round(Number.isFinite(input.durationMs) ? input.durationMs : 0))
      const createdAt = Math.floor(input.createdAt)
      const callId = nullableStr(input.callId)
      const exchangeId = nullableStr(input.exchangeId)
      const provider = nullableStr(input.provider)
      const model = nullableStr(input.model)
      const api = nullableStr(input.api)
      const reasoningLevel = nullableStr(input.reasoningLevel)
      const causeKind = input.causeKind ?? 'user_prompt'
      const triggerKind = input.triggerKind ?? 'user'
      const depth = Math.max(0, Math.floor(input.delegationDepth ?? 0))
      const parentBotId = nullableStr(input.parentBotId)

      return withTransaction(db, () => {
        const res = stmtInsertSkillUsageIgnore.run(
          eventId,
          callId,
          exchangeId,
          turnId,
          traceId,
          botId,
          botName,
          input.action,
          skillSource,
          skillRefId,
          sourceId,
          sourceLabel,
          relativePath,
          inclusionOrigin,
          skillId,
          skillName,
          targetKey,
          resolved,
          queryFilteredInt,
          scriptName,
          scriptRuntime,
          outcome,
          durationMs,
          provider,
          model,
          api,
          reasoningLevel,
          causeKind,
          triggerKind,
          depth,
          parentBotId,
          createdAt,
        )
        const inserted = Number(res.changes) > 0
        if (!inserted) return { inserted: false }

        for (const [gran, bucketStart] of [
          ['hour', floorToHourBucket(createdAt)],
          ['day', floorToDayBucket(createdAt)],
        ] as const) {
          stmtUpsertSkillRollup.run(
            gran,
            bucketStart,
            botId,
            botName,
            input.action,
            targetKey,
            skillSource,
            skillRefId ?? '',
            sourceLabel ?? '',
            relativePath ?? '',
            skillId ?? 0,
            skillName ?? '',
            resolved,
            scriptName ?? '',
            outcome,
            queryFilteredRollup,
            provider ?? '',
            model ?? '',
            api ?? '',
            reasoningLevel ?? '',
            triggerKind,
            causeKind,
            depth,
            parentBotId ?? '',
            durationMs,
            createdAt,
            createdAt,
          )
        }
        return { inserted: true }
      })
    },

    pruneInTx(rawCutoff, rollupCutoff, pruneRaw, pruneRollups) {
      const rawToolCalls = pruneRaw ? Number(stmtPruneRawToolCalls.run(rawCutoff).changes) : 0
      const rawOfferedTools = pruneRaw ? Number(stmtPruneRawOfferedTools.run(rawCutoff).changes) : 0
      const rawSkillUsage = pruneRaw ? Number(stmtPruneRawSkillUsage.run(rawCutoff).changes) : 0
      const toolRollups = pruneRollups ? Number(stmtPruneToolRollups.run(rollupCutoff).changes) : 0
      const skillRollups = pruneRollups ? Number(stmtPruneSkillRollups.run(rollupCutoff).changes) : 0
      return { rawToolCalls, rawOfferedTools, rawSkillUsage, toolRollups, skillRollups }
    },

    queryToolsDashboard(query, options = {}) {
      const nowMs = Math.floor(options.now ?? Date.now())
      const fromMs = Math.floor(Math.min(query.from, query.to))
      const toMs = Math.floor(Math.max(query.from, query.to))
      const filter: BotToolsMetricsQuery = { ...query, from: fromMs, to: toMs }
      const resolvedBucket = resolveAutoTimeBucket(fromMs, toMs, query.bucket ?? 'auto')
      const groupBy: BotToolSeriesGroupBy = query.groupBy ?? 'tool'
      const knownTools = options.knownTools ?? []

      const current = computeToolsForRange(filter, knownTools)
      let comparison: BotToolsMetricsComparison | null = null
      if (query.compare) {
        const compRange =
          query.compare.mode === 'custom'
            ? {
                from: Math.floor(Math.min(query.compare.from, query.compare.to)),
                to: Math.floor(Math.max(query.compare.from, query.compare.to)),
              }
            : computePreviousComparisonRange(fromMs, toMs)
        const prev = computeToolsForRange({ ...filter, from: compRange.from, to: compRange.to }, knownTools)
        comparison = {
          from: compRange.from,
          to: compRange.to,
          kpis: prev.kpis,
          deltas: {
            totalCalls: computeDelta(current.kpis.totalCalls, prev.kpis.totalCalls),
            distinctToolsUsed: computeDelta(current.kpis.distinctToolsUsed, prev.kpis.distinctToolsUsed),
            callsPerTurn: computeDelta(current.kpis.callsPerTurn, prev.kpis.callsPerTurn),
            errorDeniedRate: computeDelta(current.kpis.errorDeniedRate, prev.kpis.errorDeniedRate),
            avgDurationMs: computeDelta(current.kpis.avgDurationMs, prev.kpis.avgDurationMs),
            p95DurationMs: computeDelta(current.kpis.p95DurationMs, prev.kpis.p95DurationMs),
            offeredNeverCalledCount: computeDelta(
              current.kpis.offeredNeverCalledCount,
              prev.kpis.offeredNeverCalledCount,
            ),
          },
        }
      }

      return {
        degraded: false,
        degradedMessage: null,
        recordingEnabled: options.recordingEnabled ?? true,
        resolvedBucket,
        groupBy,
        kpis: current.kpis,
        comparison,
        timeSeries: queryToolsTimeSeries(filter, resolvedBucket, groupBy),
        tools: current.tools,
        unused: current.unused,
        categories: current.categories,
        filterOptions: options.filterOptions ?? getFilterOptions(),
        generatedAt: nowMs,
      }
    },

    querySkillsDashboard(query, options = {}) {
      const nowMs = Math.floor(options.now ?? Date.now())
      const fromMs = Math.floor(Math.min(query.from, query.to))
      const toMs = Math.floor(Math.max(query.from, query.to))
      const filter: BotSkillsMetricsQuery = { ...query, from: fromMs, to: toMs }
      const resolvedBucket = resolveAutoTimeBucket(fromMs, toMs, query.bucket ?? 'auto')
      const groupBy: BotSkillSeriesGroupBy = query.groupBy ?? 'skill'

      const current = computeSkillsForRange(filter)
      let comparison: BotSkillsMetricsComparison | null = null
      if (query.compare) {
        const compRange =
          query.compare.mode === 'custom'
            ? {
                from: Math.floor(Math.min(query.compare.from, query.compare.to)),
                to: Math.floor(Math.max(query.compare.from, query.compare.to)),
              }
            : computePreviousComparisonRange(fromMs, toMs)
        const prev = computeSkillsForRange({ ...filter, from: compRange.from, to: compRange.to })
        comparison = {
          from: compRange.from,
          to: compRange.to,
          kpis: prev.kpis,
          deltas: {
            totalLookups: computeDelta(current.kpis.totalLookups, prev.kpis.totalLookups),
            listSkillsCalls: computeDelta(current.kpis.listSkillsCalls, prev.kpis.listSkillsCalls),
            uniqueSkillsLookedUp: computeDelta(current.kpis.uniqueSkillsLookedUp, prev.kpis.uniqueSkillsLookedUp),
            scriptRuns: computeDelta(current.kpis.scriptRuns, prev.kpis.scriptRuns),
            lookupHitCount: computeDelta(current.kpis.lookupHitCount, prev.kpis.lookupHitCount),
            lookupMissCount: computeDelta(current.kpis.lookupMissCount, prev.kpis.lookupMissCount),
          },
        }
      }

      return {
        degraded: false,
        degradedMessage: null,
        recordingEnabled: options.recordingEnabled ?? true,
        resolvedBucket,
        groupBy,
        kpis: current.kpis,
        comparison,
        timeSeries: querySkillsTimeSeries(filter, resolvedBucket, groupBy),
        skills: current.skills,
        unresolvedTargets: current.unresolvedTargets,
        filterOptions: options.filterOptions ?? getFilterOptions(),
        generatedAt: nowMs,
      }
    },
  }
}
