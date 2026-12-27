/**
 * SQLite-backed persistence, rollups, retention pruning, and aggregated SQL
 * queries for Bot AI usage/cost metrics and correlation/causation lineage.
 *
 * Privacy invariant: never stores prompts, messages, tool arguments/outputs,
 * request/response payloads, HTTP headers, credentials, or secrets.
 */
import type { BotAiExchangeSource, BotAiExchangeStatus } from '../shared/botAiExchanges'
import {
  BOT_METRICS_MAX_ERROR_CHARS,
  BOT_METRICS_RAW_RETENTION_MS,
  BOT_METRICS_ROLLUP_RETENTION_MS,
  computePercentile,
  computePreviousComparisonRange,
  extractCliAgentIdFromCauseRef,
  floorToDayBucket,
  floorToHourBucket,
  floorToTimeBucket,
  isBotRootTriggerKind,
  isBotTurnCauseKind,
  resolveAutoTimeBucket,
  sanitizeCauseRef,
  type BotMetricCostSource,
  type BotMetricsBotLeaderboardRow,
  type BotMetricsCauseBreakdownRow,
  type BotMetricsComparison,
  type BotMetricsDashboardData,
  type BotMetricsDelta,
  type BotMetricsEdgeRow,
  type BotMetricsFilter,
  type BotMetricsFilterOptions,
  type BotMetricsKpiSummary,
  type BotMetricsModelLeaderboardRow,
  type BotMetricsQuery,
  type BotMetricsResolvedTimeBucket,
  type BotMetricsSeriesGroupBy,
  type BotMetricsTimeSeriesBucket,
  type BotMetricsTimeSeriesSegment,
  type BotMetricsTraceDetail,
  type BotMetricsTraceListQuery,
  type BotMetricsTraceListResult,
  type BotMetricsTraceSummary,
  type BotMetricsTurnExchangeRef,
  type BotMetricsTurnNode,
  type BotMetricUsageSource,
  type BotRootTriggerKind,
  type BotSkillsMetricsDashboardData,
  type BotSkillsMetricsQuery,
  type BotToolsMetricsDashboardData,
  type BotToolsMetricsQuery,
  type BotTurnCauseKind,
  type BotTurnStatus,
} from '../shared/botMetrics'
import {
  createBotToolSkillMetricsSubStore,
  type KnownBotToolDescriptor,
  type OfferedToolSnapshotItem,
  type RecordBotSkillUsageMetricInput,
  type RecordBotToolCallMetricInput,
  type RecordTurnOfferedToolsInput,
} from './botToolSkillMetricsStore'
import { withTransaction, type SqliteDatabase } from './db/sqlite'
import { redact } from './logFile'

export type {
  KnownBotToolDescriptor,
  OfferedToolSnapshotItem,
  RecordBotSkillUsageMetricInput,
  RecordBotToolCallMetricInput,
  RecordTurnOfferedToolsInput,
}

export interface StartBotTurnMetricInput {
  turnId: string
  traceId: string
  parentTurnId: string | null
  parentBotId?: string | null
  parentBotName?: string | null
  botId: string
  botName: string
  causeKind: BotTurnCauseKind
  causeRef?: string | null
  triggerKind: BotRootTriggerKind
  delegationDepth: number
  rootBotId?: string | null
  rootBotName?: string | null
  startedAt: number
}

export interface FinishBotTurnMetricInput {
  turnId: string
  finishedAt: number
  status: Exclude<BotTurnStatus, 'running'>
  errorCategory?: string | null
  errorMessage?: string | null
}

export interface RecordBotExchangeMetricInput {
  exchangeId: string
  botId: string
  botName: string
  traceId: string
  turnId: string
  parentTurnId: string | null
  parentBotId?: string | null
  parentBotName?: string | null
  causeKind: BotTurnCauseKind
  causeRef?: string | null
  triggerKind: BotRootTriggerKind
  delegationDepth: number
  rootBotId?: string | null
  rootBotName?: string | null
  source: BotAiExchangeSource
  provider: string | null
  model: string | null
  api: string | null
  reasoningLevel: string | null
  status: BotAiExchangeStatus
  createdAt: number
  completedAt: number
  durationMs: number
  httpAttemptCount: number
  messageCount: number
  toolCount: number
  errorCategory?: string | null
  errorMessage?: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  usageSource: BotMetricUsageSource
  inputCostUsd: number | null
  outputCostUsd: number | null
  cacheReadCostUsd: number | null
  cacheWriteCostUsd: number | null
  totalCostUsd: number | null
  costSource: BotMetricCostSource
  currency?: 'USD'
}

export interface PruneBotMetricsOptions {
  now?: number
  rawRetentionMs?: number
  rollupRetentionMs?: number
}

export interface PruneBotMetricsResult {
  rawExchanges: number
  rawTurns: number
  rawTraces: number
  rollups: number
  rawToolCalls: number
  rawOfferedTools: number
  rawSkillUsage: number
  toolRollups: number
  skillRollups: number
}

export interface BotMetricsStore {
  startTurn(input: StartBotTurnMetricInput): { inserted: boolean }
  recordTurnSteer(turnId: string, at?: number): boolean
  incrementTurnToolCalls(turnId: string, delta?: number, at?: number): boolean
  finishTurn(input: FinishBotTurnMetricInput): boolean
  markInterruptedTurns(nowMs?: number): number
  recordExchangeMetric(input: RecordBotExchangeMetricInput): { inserted: boolean }
  recordToolCallMetric(input: RecordBotToolCallMetricInput): { inserted: boolean }
  recordTurnOfferedTools(input: RecordTurnOfferedToolsInput): { insertedCount: number }
  recordSkillUsageMetric(input: RecordBotSkillUsageMetricInput): { inserted: boolean }
  pruneMetrics(options?: PruneBotMetricsOptions): PruneBotMetricsResult
  queryDashboard(
    query: BotMetricsQuery,
    options?: { recordingEnabled?: boolean; now?: number },
  ): BotMetricsDashboardData
  queryToolsDashboard(
    query: BotToolsMetricsQuery,
    options?: {
      recordingEnabled?: boolean
      now?: number
      knownTools?: readonly KnownBotToolDescriptor[]
    },
  ): BotToolsMetricsDashboardData
  querySkillsDashboard(
    query: BotSkillsMetricsQuery,
    options?: { recordingEnabled?: boolean; now?: number },
  ): BotSkillsMetricsDashboardData
  listTraces(query: BotMetricsTraceListQuery): BotMetricsTraceListResult
  getTraceDetail(
    traceId: string,
    options?: { includeHelpers?: boolean },
  ): BotMetricsTraceDetail | null
}

function sanitizeErrorMessage(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = redact(raw)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return null
  return cleaned.length > BOT_METRICS_MAX_ERROR_CHARS
    ? `${cleaned.slice(0, BOT_METRICS_MAX_ERROR_CHARS - 1)}…`
    : cleaned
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

function normalizeStatus(raw: unknown): BotTurnStatus {
  if (raw === 'running' || raw === 'succeeded' || raw === 'failed' || raw === 'aborted' || raw === 'interrupted') {
    return raw
  }
  return 'succeeded'
}

function normalizeUsageSource(raw: unknown): BotMetricUsageSource {
  if (raw === 'provider' || raw === 'estimated' || raw === 'partial') return raw
  return 'estimated'
}

function normalizeCostSource(raw: unknown): BotMetricCostSource {
  if (raw === 'provider' || raw === 'model_price' || raw === 'unknown') return raw
  return 'unknown'
}

function computeDelta(current: number | null, previous: number | null): BotMetricsDelta {
  if (current === null || previous === null) {
    return { current, previous, absolute: null, percent: null }
  }
  const absolute = current - previous
  const percent = previous === 0 ? (current === 0 ? 0 : null) : absolute / Math.abs(previous)
  return { current, previous, absolute, percent }
}

/**
 * Create the `BotMetricsStore` bound to an opened, migrated `bots.sqlite` connection.
 */
export function createBotMetricsStore(db: SqliteDatabase): BotMetricsStore {
  const stmtInsertTraceIgnore = db.prepare(`
    INSERT OR IGNORE INTO bot_traces (
      trace_id, root_turn_id, root_bot_id, root_bot_name, trigger_kind,
      root_cause_kind, root_cause_ref, started_at, finished_at, status,
      turn_count, max_depth, exchange_count, tool_call_count,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      reasoning_tokens, total_tokens, known_cost_usd, unknown_cost_count,
      estimated_usage_count, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'running', 0, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ?, ?)
  `)

  const stmtInsertTurnIgnore = db.prepare(`
    INSERT OR IGNORE INTO bot_turns (
      turn_id, trace_id, parent_turn_id, parent_bot_id, parent_bot_name,
      bot_id, bot_name, cause_kind, cause_ref, trigger_kind, delegation_depth,
      started_at, finished_at, duration_ms, status, steer_count, tool_call_count,
      exchange_count, error_count, retry_attempt_count,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      reasoning_tokens, total_tokens,
      input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_write_cost_usd, total_cost_usd,
      known_cost_usd, unknown_cost_count, estimated_usage_count,
      error_category, error_message, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 'running', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL, 0, 0, 0, NULL, NULL, ?, ?)
  `)

  const stmtBumpTraceTurnCount = db.prepare(`
    UPDATE bot_traces
    SET turn_count = turn_count + 1,
        max_depth = MAX(max_depth, ?),
        root_turn_id = CASE WHEN root_turn_id IS NULL AND ? IS NULL THEN ? ELSE root_turn_id END,
        updated_at = ?
    WHERE trace_id = ?
  `)

  const stmtBumpTurnSteer = db.prepare(`
    UPDATE bot_turns
    SET steer_count = steer_count + 1,
        updated_at = ?
    WHERE turn_id = ?
  `)

  const stmtGetTurnForBump = db.prepare('SELECT trace_id, started_at FROM bot_turns WHERE turn_id = ?')

  const stmtBumpTurnToolCalls = db.prepare(`
    UPDATE bot_turns
    SET tool_call_count = tool_call_count + ?,
        updated_at = ?
    WHERE turn_id = ?
  `)

  const stmtBumpTraceToolCalls = db.prepare(`
    UPDATE bot_traces
    SET tool_call_count = tool_call_count + ?,
        updated_at = ?
    WHERE trace_id = ?
  `)

  const stmtFinishTurn = db.prepare(`
    UPDATE bot_turns
    SET finished_at = ?,
        duration_ms = ?,
        status = ?,
        error_category = COALESCE(?, error_category),
        error_message = COALESCE(?, error_message),
        updated_at = ?
    WHERE turn_id = ?
  `)

  const stmtTraceTurnStatuses = db.prepare(`
    SELECT status, finished_at
    FROM bot_turns
    WHERE trace_id = ?
  `)

  const stmtUpdateTraceStatus = db.prepare(`
    UPDATE bot_traces
    SET status = ?,
        finished_at = ?,
        updated_at = ?
    WHERE trace_id = ?
  `)

  const stmtMarkInterruptedTurns = db.prepare(`
    UPDATE bot_turns
    SET status = 'interrupted',
        finished_at = COALESCE(finished_at, ?),
        duration_ms = CASE WHEN finished_at IS NULL THEN MAX(0, ? - started_at) ELSE duration_ms END,
        updated_at = ?
    WHERE status = 'running'
  `)

  const stmtMarkInterruptedTraces = db.prepare(`
    UPDATE bot_traces
    SET status = 'interrupted',
        finished_at = COALESCE(finished_at, ?),
        updated_at = ?
    WHERE status = 'running'
  `)

  const stmtInsertExchangeIgnore = db.prepare(`
    INSERT OR IGNORE INTO bot_ai_exchange_metrics (
      exchange_id, bot_id, bot_name, trace_id, turn_id, parent_turn_id, parent_bot_id,
      cause_kind, trigger_kind, delegation_depth,
      source, provider, model, api, reasoning_level, status,
      created_at, completed_at, duration_ms, http_attempt_count, message_count, tool_count,
      error_category, error_message,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
      usage_source,
      input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_write_cost_usd, total_cost_usd,
      cost_source, currency
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?,
      ?, ?, ?, ?, ?,
      ?, ?
    )
  `)

  const stmtAccumulateTurnFromExchange = db.prepare(`
    UPDATE bot_turns
    SET exchange_count = exchange_count + 1,
        error_count = error_count + ?,
        retry_attempt_count = retry_attempt_count + ?,
        input_tokens = input_tokens + ?,
        output_tokens = output_tokens + ?,
        cache_read_tokens = cache_read_tokens + ?,
        cache_write_tokens = cache_write_tokens + ?,
        reasoning_tokens = reasoning_tokens + ?,
        total_tokens = total_tokens + ?,
        input_cost_usd = CASE WHEN ? IS NOT NULL THEN COALESCE(input_cost_usd, 0) + ? ELSE input_cost_usd END,
        output_cost_usd = CASE WHEN ? IS NOT NULL THEN COALESCE(output_cost_usd, 0) + ? ELSE output_cost_usd END,
        cache_read_cost_usd = CASE WHEN ? IS NOT NULL THEN COALESCE(cache_read_cost_usd, 0) + ? ELSE cache_read_cost_usd END,
        cache_write_cost_usd = CASE WHEN ? IS NOT NULL THEN COALESCE(cache_write_cost_usd, 0) + ? ELSE cache_write_cost_usd END,
        total_cost_usd = CASE WHEN ? IS NOT NULL THEN COALESCE(total_cost_usd, 0) + ? ELSE total_cost_usd END,
        known_cost_usd = known_cost_usd + ?,
        unknown_cost_count = unknown_cost_count + ?,
        estimated_usage_count = estimated_usage_count + ?,
        updated_at = ?
    WHERE turn_id = ?
  `)

  const stmtAccumulateTraceFromExchange = db.prepare(`
    UPDATE bot_traces
    SET exchange_count = exchange_count + 1,
        input_tokens = input_tokens + ?,
        output_tokens = output_tokens + ?,
        cache_read_tokens = cache_read_tokens + ?,
        cache_write_tokens = cache_write_tokens + ?,
        reasoning_tokens = reasoning_tokens + ?,
        total_tokens = total_tokens + ?,
        known_cost_usd = known_cost_usd + ?,
        unknown_cost_count = unknown_cost_count + ?,
        estimated_usage_count = estimated_usage_count + ?,
        updated_at = ?
    WHERE trace_id = ?
  `)

  const stmtUpsertRollup = db.prepare(`
    INSERT INTO bot_metrics_rollups (
      granularity, bucket_start, bot_id, bot_name, provider, model, api, reasoning_level,
      source, trigger_kind, cause_kind, delegation_depth, parent_bot_id,
      exchange_count, ok_count, error_count, aborted_count, retry_exchange_count,
      http_attempt_sum, duration_ms_sum,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
      estimated_usage_count, known_cost_usd,
      input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_write_cost_usd,
      unknown_cost_count, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      1, ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?,
      ?, ?, ?, ?,
      ?, ?
    )
    ON CONFLICT(
      granularity, bucket_start, bot_id, provider, model, api,
      reasoning_level, source, trigger_kind, cause_kind, delegation_depth, parent_bot_id
    ) DO UPDATE SET
      bot_name = CASE WHEN excluded.bot_name != '' THEN excluded.bot_name ELSE bot_metrics_rollups.bot_name END,
      exchange_count = bot_metrics_rollups.exchange_count + 1,
      ok_count = bot_metrics_rollups.ok_count + excluded.ok_count,
      error_count = bot_metrics_rollups.error_count + excluded.error_count,
      aborted_count = bot_metrics_rollups.aborted_count + excluded.aborted_count,
      retry_exchange_count = bot_metrics_rollups.retry_exchange_count + excluded.retry_exchange_count,
      http_attempt_sum = bot_metrics_rollups.http_attempt_sum + excluded.http_attempt_sum,
      duration_ms_sum = bot_metrics_rollups.duration_ms_sum + excluded.duration_ms_sum,
      input_tokens = bot_metrics_rollups.input_tokens + excluded.input_tokens,
      output_tokens = bot_metrics_rollups.output_tokens + excluded.output_tokens,
      cache_read_tokens = bot_metrics_rollups.cache_read_tokens + excluded.cache_read_tokens,
      cache_write_tokens = bot_metrics_rollups.cache_write_tokens + excluded.cache_write_tokens,
      reasoning_tokens = bot_metrics_rollups.reasoning_tokens + excluded.reasoning_tokens,
      total_tokens = bot_metrics_rollups.total_tokens + excluded.total_tokens,
      estimated_usage_count = bot_metrics_rollups.estimated_usage_count + excluded.estimated_usage_count,
      known_cost_usd = bot_metrics_rollups.known_cost_usd + excluded.known_cost_usd,
      input_cost_usd = bot_metrics_rollups.input_cost_usd + excluded.input_cost_usd,
      output_cost_usd = bot_metrics_rollups.output_cost_usd + excluded.output_cost_usd,
      cache_read_cost_usd = bot_metrics_rollups.cache_read_cost_usd + excluded.cache_read_cost_usd,
      cache_write_cost_usd = bot_metrics_rollups.cache_write_cost_usd + excluded.cache_write_cost_usd,
      unknown_cost_count = bot_metrics_rollups.unknown_cost_count + excluded.unknown_cost_count,
      updated_at = MAX(bot_metrics_rollups.updated_at, excluded.updated_at)
  `)

  const stmtPruneRawExchanges = db.prepare('DELETE FROM bot_ai_exchange_metrics WHERE created_at < ?')
  const stmtPruneRawTurns = db.prepare(
    "DELETE FROM bot_turns WHERE status != 'running' AND COALESCE(finished_at, started_at) < ?",
  )
  const stmtPruneRawTraces = db.prepare(
    "DELETE FROM bot_traces WHERE status != 'running' AND COALESCE(finished_at, started_at) < ? AND NOT EXISTS (SELECT 1 FROM bot_turns t WHERE t.trace_id = bot_traces.trace_id)",
  )
  const stmtPruneRollups = db.prepare('DELETE FROM bot_metrics_rollups WHERE bucket_start < ?')

  function ensureTurnAndTraceInTx(input: StartBotTurnMetricInput): { inserted: boolean } {
    const startedAt = Math.floor(input.startedAt)
    const depth = Math.max(0, Math.floor(input.delegationDepth))
    const botName = input.botName.trim() || input.botId
    const rootBotId = input.rootBotId?.trim() || input.botId
    const rootBotName = input.rootBotName?.trim() || botName
    const causeRef = sanitizeCauseRef(input.causeRef)
    const parentTurnId = input.parentTurnId?.trim() || null
    const parentBotId = input.parentBotId?.trim() || null
    const parentBotName = input.parentBotName?.trim() || null

    stmtInsertTraceIgnore.run(
      input.traceId,
      parentTurnId === null ? input.turnId : null,
      rootBotId,
      rootBotName,
      input.triggerKind,
      input.causeKind,
      causeRef,
      startedAt,
      depth,
      startedAt,
      startedAt,
    )

    const turnRes = stmtInsertTurnIgnore.run(
      input.turnId,
      input.traceId,
      parentTurnId,
      parentBotId,
      parentBotName,
      input.botId,
      botName,
      input.causeKind,
      causeRef,
      input.triggerKind,
      depth,
      startedAt,
      startedAt,
      startedAt,
    )
    const inserted = Number(turnRes.changes) > 0
    if (inserted) {
      stmtBumpTraceTurnCount.run(depth, parentTurnId, input.turnId, startedAt, input.traceId)
    }
    return { inserted }
  }

  function refreshTraceStatusInTx(traceId: string, nowMs: number): void {
    const rows = stmtTraceTurnStatuses.all(traceId)
    if (rows.length === 0) return
    let hasRunning = false
    let hasFailed = false
    let hasAborted = false
    let hasInterrupted = false
    let maxFinished: number | null = null
    for (const row of rows) {
      const st = normalizeStatus(row.status)
      if (st === 'running') hasRunning = true
      else if (st === 'failed') hasFailed = true
      else if (st === 'aborted') hasAborted = true
      else if (st === 'interrupted') hasInterrupted = true
      const fin = nullableNum(row.finished_at)
      if (fin !== null && (maxFinished === null || fin > maxFinished)) {
        maxFinished = fin
      }
    }
    const nextStatus: BotTurnStatus = hasRunning
      ? 'running'
      : hasFailed
        ? 'failed'
        : hasAborted
          ? 'aborted'
          : hasInterrupted
            ? 'interrupted'
            : 'succeeded'
    stmtUpdateTraceStatus.run(nextStatus, hasRunning ? null : (maxFinished ?? nowMs), nowMs, traceId)
  }

  function buildExchangeWhere(
    filter: BotMetricsFilter,
    alias: string,
    fromOverride?: number,
    toOverride?: number,
  ): { clause: string; params: Array<string | number> } {
    const conditions: string[] = []
    const params: Array<string | number> = []
    const col = (name: string) => (alias ? `${alias}.${name}` : name)

    const fromMs = Math.floor(fromOverride ?? filter.from)
    const toMs = Math.floor(toOverride ?? filter.to)
    conditions.push(`${col('created_at')} >= ? AND ${col('created_at')} <= ?`)
    params.push(fromMs, toMs)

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
    if (filter.source?.trim()) {
      conditions.push(`${col('source')} = ?`)
      params.push(filter.source.trim())
    } else if (filter.includeHelpers === false) {
      conditions.push(`${col('source')} = 'chat'`)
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
    return { clause: conditions.join(' AND '), params }
  }

  function buildRollupWhere(
    filter: BotMetricsFilter,
    granularity: 'hour' | 'day',
    bucketFrom: number,
    bucketToExclusive: number,
    alias?: string,
  ): { clause: string; params: Array<string | number> } {
    const col = (name: string) => (alias ? `${alias}.${name}` : name)
    const conditions: string[] = [
      `${col('granularity')} = ?`,
      `${col('bucket_start')} >= ?`,
      `${col('bucket_start')} < ?`,
    ]
    const params: Array<string | number> = [granularity, Math.floor(bucketFrom), Math.floor(bucketToExclusive)]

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
    if (filter.source?.trim()) {
      conditions.push(`${col('source')} = ?`)
      params.push(filter.source.trim())
    } else if (filter.includeHelpers === false) {
      conditions.push(`${col('source')} = 'chat'`)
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
    return { clause: conditions.join(' AND '), params }
  }

  function resolveRawSplit(
    fromMs: number,
    toMs: number,
    rollupGran: 'hour' | 'day' = 'day',
  ): {
    rawFrom: number
    useRollupsBeforeRaw: boolean
    rollupToExclusive: number
  } {
    const row = db.prepare('SELECT MIN(created_at) AS min_raw FROM bot_ai_exchange_metrics').get()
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

  function computeKpisForRange(filter: BotMetricsFilter): BotMetricsKpiSummary {
    const fromMs = Math.floor(filter.from)
    const toMs = Math.floor(filter.to)
    const rollupGran: 'hour' | 'day' = toMs - fromMs <= 7 * 24 * 60 * 60 * 1_000 ? 'hour' : 'day'
    const { rawFrom, useRollupsBeforeRaw, rollupToExclusive } = resolveRawSplit(fromMs, toMs, rollupGran)

    let knownCostUsd = 0
    let unknownCostCount = 0
    let providerCostCount = 0
    let modelPriceCostCount = 0
    let estimatedUsageCount = 0
    let inputTokens = 0
    let outputTokens = 0
    let cacheReadTokens = 0
    let cacheWriteTokens = 0
    let reasoningTokens = 0
    let totalTokens = 0
    let requestCount = 0
    let durationSum = 0
    let errorCount = 0
    let abortCount = 0
    let retryExchangeCount = 0
    let directRootCostUsd = 0
    let directRootRequestCount = 0
    let directRootUnknownCostCount = 0
    let delegatedCostUsd = 0
    let delegatedRequestCount = 0
    let delegatedUnknownCostCount = 0
    let directRootTokens = 0
    let delegatedTokens = 0
    let maxDelegationDepth = 0
    let cacheSavingsSum = 0
    let hasCacheSavingsSample = false
    let usedRollups = false

    let turnCount = 0
    let rootTraceCount = 0
    let toolCallCount = 0
    let depthSum = 0
    let depthCount = 0
    const durations: number[] = []

    if (rawFrom <= toMs) {
      const { clause, params } = buildExchangeWhere(filter, 'e', rawFrom, toMs)
      const agg = db
        .prepare(
          `SELECT
             COUNT(*) AS request_count,
             COALESCE(SUM(CASE WHEN e.total_cost_usd IS NOT NULL THEN e.total_cost_usd ELSE 0 END), 0) AS known_cost_usd,
             COALESCE(SUM(CASE WHEN e.cost_source = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_cost_count,
             COALESCE(SUM(CASE WHEN e.cost_source = 'provider' THEN 1 ELSE 0 END), 0) AS provider_cost_count,
             COALESCE(SUM(CASE WHEN e.cost_source = 'model_price' THEN 1 ELSE 0 END), 0) AS model_price_cost_count,
             COALESCE(SUM(CASE WHEN e.usage_source != 'provider' THEN 1 ELSE 0 END), 0) AS estimated_usage_count,
             COALESCE(SUM(e.input_tokens), 0) AS input_tokens,
             COALESCE(SUM(e.output_tokens), 0) AS output_tokens,
             COALESCE(SUM(e.cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(e.cache_write_tokens), 0) AS cache_write_tokens,
             COALESCE(SUM(e.reasoning_tokens), 0) AS reasoning_tokens,
             COALESCE(SUM(e.total_tokens), 0) AS total_tokens,
             COALESCE(SUM(e.duration_ms), 0) AS duration_sum,
             COALESCE(SUM(CASE WHEN e.status = 'error' THEN 1 ELSE 0 END), 0) AS error_count,
             COALESCE(SUM(CASE WHEN e.status = 'aborted' THEN 1 ELSE 0 END), 0) AS abort_count,
             COALESCE(SUM(CASE WHEN e.http_attempt_count > 1 THEN 1 ELSE 0 END), 0) AS retry_exchange_count,
             COALESCE(SUM(CASE WHEN e.delegation_depth = 0 AND e.total_cost_usd IS NOT NULL THEN e.total_cost_usd ELSE 0 END), 0) AS direct_root_cost_usd,
             COALESCE(SUM(CASE WHEN e.delegation_depth = 0 THEN 1 ELSE 0 END), 0) AS direct_root_request_count,
             COALESCE(SUM(CASE WHEN e.delegation_depth = 0 AND e.cost_source = 'unknown' THEN 1 ELSE 0 END), 0) AS direct_root_unknown_cost_count,
             COALESCE(SUM(CASE WHEN e.delegation_depth > 0 AND e.total_cost_usd IS NOT NULL THEN e.total_cost_usd ELSE 0 END), 0) AS delegated_cost_usd,
             COALESCE(SUM(CASE WHEN e.delegation_depth > 0 THEN 1 ELSE 0 END), 0) AS delegated_request_count,
             COALESCE(SUM(CASE WHEN e.delegation_depth > 0 AND e.cost_source = 'unknown' THEN 1 ELSE 0 END), 0) AS delegated_unknown_cost_count,
             COALESCE(SUM(CASE WHEN e.delegation_depth = 0 THEN e.total_tokens ELSE 0 END), 0) AS direct_root_tokens,
             COALESCE(SUM(CASE WHEN e.delegation_depth > 0 THEN e.total_tokens ELSE 0 END), 0) AS delegated_tokens,
             COALESCE(MAX(e.delegation_depth), 0) AS max_depth,
             COUNT(DISTINCT e.turn_id) AS turn_count,
             COUNT(DISTINCT e.trace_id) AS trace_count
           FROM bot_ai_exchange_metrics e
           WHERE ${clause}`,
        )
        .get(...params)

      if (agg && num(agg.request_count) > 0) {
        requestCount += num(agg.request_count)
        knownCostUsd += num(agg.known_cost_usd)
        unknownCostCount += num(agg.unknown_cost_count)
        providerCostCount += num(agg.provider_cost_count)
        modelPriceCostCount += num(agg.model_price_cost_count)
        estimatedUsageCount += num(agg.estimated_usage_count)
        inputTokens += num(agg.input_tokens)
        outputTokens += num(agg.output_tokens)
        cacheReadTokens += num(agg.cache_read_tokens)
        cacheWriteTokens += num(agg.cache_write_tokens)
        reasoningTokens += num(agg.reasoning_tokens)
        totalTokens += num(agg.total_tokens)
        durationSum += num(agg.duration_sum)
        errorCount += num(agg.error_count)
        abortCount += num(agg.abort_count)
        retryExchangeCount += num(agg.retry_exchange_count)
        directRootCostUsd += num(agg.direct_root_cost_usd)
        directRootRequestCount += num(agg.direct_root_request_count)
        directRootUnknownCostCount += num(agg.direct_root_unknown_cost_count)
        delegatedCostUsd += num(agg.delegated_cost_usd)
        delegatedRequestCount += num(agg.delegated_request_count)
        delegatedUnknownCostCount += num(agg.delegated_unknown_cost_count)
        directRootTokens += num(agg.direct_root_tokens)
        delegatedTokens += num(agg.delegated_tokens)
        maxDelegationDepth = Math.max(maxDelegationDepth, num(agg.max_depth))
        turnCount += num(agg.turn_count)
        rootTraceCount += num(agg.trace_count)

        const durRows = db
          .prepare(`SELECT e.duration_ms FROM bot_ai_exchange_metrics e WHERE ${clause} ORDER BY e.duration_ms ASC`)
          .all(...params)
        for (const r of durRows) durations.push(num(r.duration_ms))

        const turnAgg = db
          .prepare(
            `SELECT
               COALESCE(SUM(t.tool_call_count), 0) AS tool_calls,
               COALESCE(SUM(t.delegation_depth), 0) AS depth_sum,
               COUNT(*) AS matched_turns
             FROM bot_turns t
             WHERE t.turn_id IN (SELECT DISTINCT e.turn_id FROM bot_ai_exchange_metrics e WHERE ${clause})`,
          )
          .get(...params)
        if (turnAgg) {
          toolCallCount += num(turnAgg.tool_calls)
          depthSum += num(turnAgg.depth_sum)
          depthCount += num(turnAgg.matched_turns)
        }

        const savingsRows = db
          .prepare(
            `SELECT e.input_tokens, e.cache_read_tokens, e.input_cost_usd, e.cache_read_cost_usd
             FROM bot_ai_exchange_metrics e
             WHERE ${clause}
               AND e.cache_read_tokens > 0
               AND e.input_tokens > 0
               AND e.input_cost_usd IS NOT NULL
               AND e.cache_read_cost_usd IS NOT NULL`,
          )
          .all(...params)
        for (const r of savingsRows) {
          const inTok = num(r.input_tokens)
          const crTok = num(r.cache_read_tokens)
          const inCost = num(r.input_cost_usd)
          const crCost = num(r.cache_read_cost_usd)
          if (inTok > 0 && crTok > 0) {
            const fullInputCostForCache = (inCost / inTok) * crTok
            const saved = fullInputCostForCache - crCost
            if (saved > 0) {
              cacheSavingsSum += saved
              hasCacheSavingsSample = true
            }
          }
        }
      }
    }

    if (useRollupsBeforeRaw && fromMs < rollupToExclusive) {
      const bucketFrom = rollupGran === 'hour' ? floorToHourBucket(fromMs) : floorToDayBucket(fromMs)
      const { clause, params } = buildRollupWhere(filter, rollupGran, bucketFrom, rollupToExclusive)
      const rAgg = db
        .prepare(
          `SELECT
             COALESCE(SUM(exchange_count), 0) AS request_count,
             COALESCE(SUM(known_cost_usd), 0) AS known_cost_usd,
             COALESCE(SUM(unknown_cost_count), 0) AS unknown_cost_count,
             COALESCE(SUM(estimated_usage_count), 0) AS estimated_usage_count,
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens,
             COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
             COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
             COALESCE(SUM(total_tokens), 0) AS total_tokens,
             COALESCE(SUM(duration_ms_sum), 0) AS duration_sum,
             COALESCE(SUM(error_count), 0) AS error_count,
             COALESCE(SUM(aborted_count), 0) AS abort_count,
             COALESCE(SUM(retry_exchange_count), 0) AS retry_exchange_count,
             COALESCE(SUM(CASE WHEN delegation_depth = 0 THEN known_cost_usd ELSE 0 END), 0) AS direct_root_cost_usd,
             COALESCE(SUM(CASE WHEN delegation_depth = 0 THEN exchange_count ELSE 0 END), 0) AS direct_root_request_count,
             COALESCE(SUM(CASE WHEN delegation_depth = 0 THEN unknown_cost_count ELSE 0 END), 0) AS direct_root_unknown_cost_count,
             COALESCE(SUM(CASE WHEN delegation_depth > 0 THEN known_cost_usd ELSE 0 END), 0) AS delegated_cost_usd,
             COALESCE(SUM(CASE WHEN delegation_depth > 0 THEN exchange_count ELSE 0 END), 0) AS delegated_request_count,
             COALESCE(SUM(CASE WHEN delegation_depth > 0 THEN unknown_cost_count ELSE 0 END), 0) AS delegated_unknown_cost_count,
             COALESCE(SUM(CASE WHEN delegation_depth = 0 THEN total_tokens ELSE 0 END), 0) AS direct_root_tokens,
             COALESCE(SUM(CASE WHEN delegation_depth > 0 THEN total_tokens ELSE 0 END), 0) AS delegated_tokens,
             COALESCE(MAX(delegation_depth), 0) AS max_depth
           FROM bot_metrics_rollups
           WHERE ${clause}`,
        )
        .get(...params)
      if (rAgg && num(rAgg.request_count) > 0) {
        usedRollups = true
        requestCount += num(rAgg.request_count)
        knownCostUsd += num(rAgg.known_cost_usd)
        unknownCostCount += num(rAgg.unknown_cost_count)
        estimatedUsageCount += num(rAgg.estimated_usage_count)
        inputTokens += num(rAgg.input_tokens)
        outputTokens += num(rAgg.output_tokens)
        cacheReadTokens += num(rAgg.cache_read_tokens)
        cacheWriteTokens += num(rAgg.cache_write_tokens)
        reasoningTokens += num(rAgg.reasoning_tokens)
        totalTokens += num(rAgg.total_tokens)
        durationSum += num(rAgg.duration_sum)
        errorCount += num(rAgg.error_count)
        abortCount += num(rAgg.abort_count)
        retryExchangeCount += num(rAgg.retry_exchange_count)
        directRootCostUsd += num(rAgg.direct_root_cost_usd)
        directRootRequestCount += num(rAgg.direct_root_request_count)
        directRootUnknownCostCount += num(rAgg.direct_root_unknown_cost_count)
        delegatedCostUsd += num(rAgg.delegated_cost_usd)
        delegatedRequestCount += num(rAgg.delegated_request_count)
        delegatedUnknownCostCount += num(rAgg.delegated_unknown_cost_count)
        directRootTokens += num(rAgg.direct_root_tokens)
        delegatedTokens += num(rAgg.delegated_tokens)
        maxDelegationDepth = Math.max(maxDelegationDepth, num(rAgg.max_depth))
      }
    }

    const totalPromptDenominator = inputTokens + cacheReadTokens + cacheWriteTokens
    const cacheHitRate = totalPromptDenominator > 0 ? cacheReadTokens / totalPromptDenominator : null
    const allCostUnknown = requestCount > 0 && unknownCostCount >= requestCount
    const costPerRequestUsd = requestCount > 0 && !allCostUnknown ? knownCostUsd / requestCount : null
    const costPerTurnUsd = turnCount > 0 && !allCostUnknown ? knownCostUsd / turnCount : null
    const costPerRootTraceUsd = rootTraceCount > 0 && !allCostUnknown ? knownCostUsd / rootTraceCount : null
    const tokensPerRequest = requestCount > 0 ? totalTokens / requestCount : null
    const tokensPerTurn = turnCount > 0 ? totalTokens / turnCount : null
    const toolCallsPerTurn = turnCount > 0 ? toolCallCount / turnCount : null
    const avgDurationMs = requestCount > 0 ? durationSum / requestCount : null
    const errorRate = requestCount > 0 ? errorCount / requestCount : null
    const abortRate = requestCount > 0 ? abortCount / requestCount : null
    const retryRate = requestCount > 0 ? retryExchangeCount / requestCount : null
    const knownPartitionTotal = directRootCostUsd + delegatedCostUsd
    const delegatedCostShare = knownPartitionTotal > 0 ? delegatedCostUsd / knownPartitionTotal : null
    const delegatedTokenShare = totalTokens > 0 ? delegatedTokens / totalTokens : null
    const avgFanOut = rootTraceCount > 0 ? Math.max(0, turnCount - rootTraceCount) / rootTraceCount : null
    const avgDelegationDepth = depthCount > 0 ? depthSum / depthCount : null

    return {
      knownCostUsd,
      unknownCostCount,
      providerCostCount,
      modelPriceCostCount,
      hasUnknownCost: unknownCostCount > 0,
      estimatedUsageCount,
      hasEstimatedUsage: estimatedUsageCount > 0,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
      requestCount,
      turnCount,
      rootTraceCount,
      cacheHitRate,
      cacheSavingsUsd: hasCacheSavingsSample ? cacheSavingsSum : null,
      costPerRequestUsd,
      costPerTurnUsd,
      costPerRootTraceUsd,
      tokensPerRequest,
      tokensPerTurn,
      toolCallsPerTurn,
      toolCallCount,
      latencyP50Ms: computePercentile(durations, 0.5),
      latencyP95Ms: computePercentile(durations, 0.95),
      avgDurationMs,
      errorCount,
      abortCount,
      retryExchangeCount,
      errorRate,
      abortRate,
      retryRate,
      directRootCostUsd,
      directRootRequestCount,
      directRootUnknownCostCount,
      delegatedCostUsd,
      delegatedRequestCount,
      delegatedUnknownCostCount,
      delegatedCostShare,
      directRootTokens,
      delegatedTokens,
      delegatedTokenShare,
      avgFanOut,
      avgDelegationDepth,
      maxDelegationDepth,
      usedRollups,
    }
  }

  function queryTimeSeries(
    filter: BotMetricsFilter,
    resolvedBucket: BotMetricsResolvedTimeBucket,
    groupBy: BotMetricsSeriesGroupBy,
  ): BotMetricsTimeSeriesBucket[] {
    const fromMs = Math.floor(filter.from)
    const toMs = Math.floor(filter.to)
    const rollupGran: 'hour' | 'day' = resolvedBucket === 'hour' ? 'hour' : 'day'
    const { rawFrom, useRollupsBeforeRaw, rollupToExclusive } = resolveRawSplit(fromMs, toMs, rollupGran)

    const buckets = new Map<
      number,
      {
        bucketStart: number
        knownCostUsd: number
        unknownCostCount: number
        inputTokens: number
        outputTokens: number
        cacheReadTokens: number
        cacheWriteTokens: number
        totalTokens: number
        requestCount: number
        directRootCostUsd: number
        delegatedCostUsd: number
        directRootTokens: number
        delegatedTokens: number
        segments: Map<string, BotMetricsTimeSeriesSegment>
      }
    >()

    const addSample = (sample: {
      at: number
      segKey: string
      segLabel: string
      knownCostUsd: number
      unknownCostCount: number
      inputTokens: number
      outputTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
      totalTokens: number
      requestCount: number
      delegationDepth: number
    }) => {
      const bStart = floorToTimeBucket(sample.at, resolvedBucket)
      let b = buckets.get(bStart)
      if (!b) {
        b = {
          bucketStart: bStart,
          knownCostUsd: 0,
          unknownCostCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          requestCount: 0,
          directRootCostUsd: 0,
          delegatedCostUsd: 0,
          directRootTokens: 0,
          delegatedTokens: 0,
          segments: new Map(),
        }
        buckets.set(bStart, b)
      }
      b.knownCostUsd += sample.knownCostUsd
      b.unknownCostCount += sample.unknownCostCount
      b.inputTokens += sample.inputTokens
      b.outputTokens += sample.outputTokens
      b.cacheReadTokens += sample.cacheReadTokens
      b.cacheWriteTokens += sample.cacheWriteTokens
      b.totalTokens += sample.totalTokens
      b.requestCount += sample.requestCount
      if (sample.delegationDepth === 0) {
        b.directRootCostUsd += sample.knownCostUsd
        b.directRootTokens += sample.totalTokens
      } else {
        b.delegatedCostUsd += sample.knownCostUsd
        b.delegatedTokens += sample.totalTokens
      }
      let seg = b.segments.get(sample.segKey)
      if (!seg) {
        seg = {
          key: sample.segKey,
          label: sample.segLabel,
          knownCostUsd: 0,
          unknownCostCount: 0,
          totalTokens: 0,
          requestCount: 0,
        }
        b.segments.set(sample.segKey, seg)
      }
      seg.knownCostUsd += sample.knownCostUsd
      seg.unknownCostCount += sample.unknownCostCount
      seg.totalTokens += sample.totalTokens
      seg.requestCount += sample.requestCount
    }

    const segmentOf = (row: Record<string, unknown>): { key: string; label: string } => {
      switch (groupBy) {
        case 'bot': {
          const id = cleanStr(row.bot_id) || 'unknown'
          const name = cleanStr(row.resolved_bot_name) || cleanStr(row.bot_name) || id
          return { key: id, label: name }
        }
        case 'model': {
          const prov = cleanStr(row.provider)
          const mod = cleanStr(row.model) || 'unknown'
          const label = prov ? `${prov}/${mod}` : mod
          return { key: label, label }
        }
        case 'cause': {
          const cause = cleanStr(row.cause_kind) || 'system'
          return { key: cause, label: cause }
        }
        case 'trigger': {
          const trig = cleanStr(row.trigger_kind) || 'system'
          return { key: trig, label: trig }
        }
      }
    }

    if (rawFrom <= toMs) {
      const { clause, params } = buildExchangeWhere(filter, 'e', rawFrom, toMs)
      const rows = db
        .prepare(
          `SELECT
             e.created_at, e.bot_id, e.bot_name, b.name AS resolved_bot_name,
             e.provider, e.model, e.cause_kind, e.trigger_kind, e.delegation_depth,
             e.input_tokens, e.output_tokens, e.cache_read_tokens, e.cache_write_tokens, e.total_tokens,
             e.total_cost_usd, e.cost_source
           FROM bot_ai_exchange_metrics e
           LEFT JOIN bots b ON b.id = e.bot_id
           WHERE ${clause}
           ORDER BY e.created_at ASC`,
        )
        .all(...params)
      for (const row of rows) {
        const seg = segmentOf(row)
        const cost = nullableNum(row.total_cost_usd) ?? 0
        addSample({
          at: num(row.created_at),
          segKey: seg.key,
          segLabel: seg.label,
          knownCostUsd: cost,
          unknownCostCount: row.cost_source === 'unknown' ? 1 : 0,
          inputTokens: num(row.input_tokens),
          outputTokens: num(row.output_tokens),
          cacheReadTokens: num(row.cache_read_tokens),
          cacheWriteTokens: num(row.cache_write_tokens),
          totalTokens: num(row.total_tokens),
          requestCount: 1,
          delegationDepth: num(row.delegation_depth),
        })
      }
    }

    if (useRollupsBeforeRaw && fromMs < rollupToExclusive) {
      const bucketFrom = rollupGran === 'hour' ? floorToHourBucket(fromMs) : floorToDayBucket(fromMs)
      const { clause, params } = buildRollupWhere(filter, rollupGran, bucketFrom, rollupToExclusive, 'r')
      const rows = db
        .prepare(
          `SELECT
             r.bucket_start, r.bot_id, r.bot_name, b.name AS resolved_bot_name,
             r.provider, r.model, r.cause_kind, r.trigger_kind, r.delegation_depth,
             r.exchange_count, r.input_tokens, r.output_tokens, r.cache_read_tokens,
             r.cache_write_tokens, r.total_tokens, r.known_cost_usd, r.unknown_cost_count
           FROM bot_metrics_rollups r
           LEFT JOIN bots b ON b.id = r.bot_id
           WHERE ${clause}
           ORDER BY r.bucket_start ASC`,
        )
        .all(...params)
      for (const row of rows) {
        const seg = segmentOf(row)
        addSample({
          at: num(row.bucket_start),
          segKey: seg.key,
          segLabel: seg.label,
          knownCostUsd: num(row.known_cost_usd),
          unknownCostCount: num(row.unknown_cost_count),
          inputTokens: num(row.input_tokens),
          outputTokens: num(row.output_tokens),
          cacheReadTokens: num(row.cache_read_tokens),
          cacheWriteTokens: num(row.cache_write_tokens),
          totalTokens: num(row.total_tokens),
          requestCount: num(row.exchange_count),
          delegationDepth: num(row.delegation_depth),
        })
      }
    }

    return [...buckets.values()]
      .sort((a, b) => a.bucketStart - b.bucketStart)
      .map((b) => ({
        bucketStart: b.bucketStart,
        knownCostUsd: b.knownCostUsd,
        unknownCostCount: b.unknownCostCount,
        inputTokens: b.inputTokens,
        outputTokens: b.outputTokens,
        cacheReadTokens: b.cacheReadTokens,
        cacheWriteTokens: b.cacheWriteTokens,
        totalTokens: b.totalTokens,
        requestCount: b.requestCount,
        directRootCostUsd: b.directRootCostUsd,
        delegatedCostUsd: b.delegatedCostUsd,
        directRootTokens: b.directRootTokens,
        delegatedTokens: b.delegatedTokens,
        segments: [...b.segments.values()].sort(
          (a, c) => c.knownCostUsd - a.knownCostUsd || c.totalTokens - a.totalTokens || a.label.localeCompare(c.label),
        ),
      }))
  }

  function queryBotLeaderboard(filter: BotMetricsFilter): BotMetricsBotLeaderboardRow[] {
    const fromMs = Math.floor(filter.from)
    const toMs = Math.floor(filter.to)
    const { rawFrom, useRollupsBeforeRaw, rollupToExclusive } = resolveRawSplit(fromMs, toMs, 'day')

    const byBot = new Map<
      string,
      {
        botId: string
        botName: string
        requestCount: number
        turnIds: Set<string>
        directTokens: number
        directKnownCostUsd: number
        directUnknownCostCount: number
        delegatedTokens: number
        delegatedKnownCostUsd: number
        delegatedRequestCount: number
        delegatedUnknownCostCount: number
        inputTokens: number
        cacheReadTokens: number
        cacheWriteTokens: number
        durationSum: number
        errorCount: number
        estimatedUsageCount: number
      }
    >()

    const ensureBot = (botId: string, botName: string) => {
      let entry = byBot.get(botId)
      if (!entry) {
        entry = {
          botId,
          botName: botName || botId,
          requestCount: 0,
          turnIds: new Set(),
          directTokens: 0,
          directKnownCostUsd: 0,
          directUnknownCostCount: 0,
          delegatedTokens: 0,
          delegatedKnownCostUsd: 0,
          delegatedRequestCount: 0,
          delegatedUnknownCostCount: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          durationSum: 0,
          errorCount: 0,
          estimatedUsageCount: 0,
        }
        byBot.set(botId, entry)
      } else if (botName && entry.botName === botId) {
        entry.botName = botName
      }
      return entry
    }

    if (rawFrom <= toMs) {
      const { clause, params } = buildExchangeWhere(filter, 'e', rawFrom, toMs)
      const directRows = db
        .prepare(
          `SELECT
             e.bot_id,
             COALESCE(NULLIF(b.name, ''), NULLIF(e.bot_name, ''), e.bot_id) AS resolved_name,
             COUNT(*) AS request_count,
             COUNT(DISTINCT e.turn_id) AS turn_count,
             COALESCE(SUM(e.total_tokens), 0) AS total_tokens,
             COALESCE(SUM(e.input_tokens), 0) AS input_tokens,
             COALESCE(SUM(e.cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(e.cache_write_tokens), 0) AS cache_write_tokens,
             COALESCE(SUM(CASE WHEN e.total_cost_usd IS NOT NULL THEN e.total_cost_usd ELSE 0 END), 0) AS known_cost_usd,
             COALESCE(SUM(CASE WHEN e.cost_source = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_cost_count,
             COALESCE(SUM(e.duration_ms), 0) AS duration_sum,
             COALESCE(SUM(CASE WHEN e.status = 'error' THEN 1 ELSE 0 END), 0) AS error_count,
             COALESCE(SUM(CASE WHEN e.usage_source != 'provider' THEN 1 ELSE 0 END), 0) AS estimated_usage_count
           FROM bot_ai_exchange_metrics e
           LEFT JOIN bots b ON b.id = e.bot_id
           WHERE ${clause}
           GROUP BY e.bot_id`,
        )
        .all(...params)

      for (const row of directRows) {
        const botId = cleanStr(row.bot_id)
        if (!botId) continue
        const entry = ensureBot(botId, cleanStr(row.resolved_name))
        entry.requestCount += num(row.request_count)
        for (let i = 0; i < num(row.turn_count); i++) entry.turnIds.add(`raw:${botId}:${i}`)
        entry.directTokens += num(row.total_tokens)
        entry.directKnownCostUsd += num(row.known_cost_usd)
        entry.directUnknownCostCount += num(row.unknown_cost_count)
        entry.inputTokens += num(row.input_tokens)
        entry.cacheReadTokens += num(row.cache_read_tokens)
        entry.cacheWriteTokens += num(row.cache_write_tokens)
        entry.durationSum += num(row.duration_sum)
        entry.errorCount += num(row.error_count)
        entry.estimatedUsageCount += num(row.estimated_usage_count)
      }

      // Compute delegated (strict descendant) cost/tokens attributed to each delegating bot via trace trees,
      // counting each descendant exchange at most once per ancestor bot (no double counting).
      // Use a subquery rather than binding trace_id lists in JS to stay under SQLite's bind-variable cap.
      const turns = db
        .prepare(
          `SELECT turn_id, trace_id, parent_turn_id, bot_id, bot_name
           FROM bot_turns
           WHERE trace_id IN (SELECT DISTINCT e.trace_id FROM bot_ai_exchange_metrics e WHERE ${clause})`,
        )
        .all(...params)
      if (turns.length > 0) {
        const turnById = new Map<string, { turnId: string; parentTurnId: string | null; botId: string; botName: string }>()
        for (const t of turns) {
          turnById.set(cleanStr(t.turn_id), {
            turnId: cleanStr(t.turn_id),
            parentTurnId: nullableStr(t.parent_turn_id),
            botId: cleanStr(t.bot_id),
            botName: cleanStr(t.bot_name),
          })
        }

        const exchangePerTurn = db
          .prepare(
            `SELECT
               e.turn_id,
               COUNT(*) AS request_count,
               COALESCE(SUM(e.total_tokens), 0) AS tokens,
               COALESCE(SUM(CASE WHEN e.total_cost_usd IS NOT NULL THEN e.total_cost_usd ELSE 0 END), 0) AS cost_usd,
               COALESCE(SUM(CASE WHEN e.cost_source = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_cost_count
             FROM bot_ai_exchange_metrics e
             WHERE ${clause}
             GROUP BY e.turn_id`,
          )
          .all(...params)

        for (const row of exchangePerTurn) {
          const turnId = cleanStr(row.turn_id)
          const turn = turnById.get(turnId)
          if (!turn || !turn.parentTurnId) continue
          const reqs = num(row.request_count)
          const tokens = num(row.tokens)
          const costUsd = num(row.cost_usd)
          const unknownReqs = num(row.unknown_cost_count)
          // Walk ancestors with cycle protection; attribute each descendant turn at most once per ancestor bot.
          const visitedTurns = new Set<string>([turnId])
          const creditedBots = new Set<string>([turn.botId])
          let cursor: string | null = turn.parentTurnId
          while (cursor && !visitedTurns.has(cursor)) {
            visitedTurns.add(cursor)
            const anc = turnById.get(cursor)
            if (!anc) break
            if (!creditedBots.has(anc.botId)) {
              creditedBots.add(anc.botId)
              const botEntry = byBot.get(anc.botId)
              if (botEntry) {
                botEntry.delegatedTokens += tokens
                botEntry.delegatedKnownCostUsd += costUsd
                botEntry.delegatedRequestCount += reqs
                botEntry.delegatedUnknownCostCount += unknownReqs
              }
            }
            cursor = anc.parentTurnId
          }
        }
      }
    }

    if (useRollupsBeforeRaw && fromMs < rollupToExclusive) {
      const { clause, params } = buildRollupWhere(filter, 'day', floorToDayBucket(fromMs), rollupToExclusive, 'r')
      const rollupRows = db
        .prepare(
          `SELECT
             r.bot_id,
             COALESCE(NULLIF(b.name, ''), NULLIF(r.bot_name, ''), r.bot_id) AS resolved_name,
             COALESCE(SUM(r.exchange_count), 0) AS request_count,
             COALESCE(SUM(r.total_tokens), 0) AS total_tokens,
             COALESCE(SUM(r.input_tokens), 0) AS input_tokens,
             COALESCE(SUM(r.cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(r.cache_write_tokens), 0) AS cache_write_tokens,
             COALESCE(SUM(r.known_cost_usd), 0) AS known_cost_usd,
             COALESCE(SUM(r.unknown_cost_count), 0) AS unknown_cost_count,
             COALESCE(SUM(r.duration_ms_sum), 0) AS duration_sum,
             COALESCE(SUM(r.error_count), 0) AS error_count,
             COALESCE(SUM(r.estimated_usage_count), 0) AS estimated_usage_count
           FROM bot_metrics_rollups r
           LEFT JOIN bots b ON b.id = r.bot_id
           WHERE ${clause}
           GROUP BY r.bot_id`,
        )
        .all(...params)
      for (const row of rollupRows) {
        const botId = cleanStr(row.bot_id)
        if (!botId) continue
        const entry = ensureBot(botId, cleanStr(row.resolved_name))
        entry.requestCount += num(row.request_count)
        entry.directTokens += num(row.total_tokens)
        entry.directKnownCostUsd += num(row.known_cost_usd)
        entry.directUnknownCostCount += num(row.unknown_cost_count)
        entry.inputTokens += num(row.input_tokens)
        entry.cacheReadTokens += num(row.cache_read_tokens)
        entry.cacheWriteTokens += num(row.cache_write_tokens)
        entry.durationSum += num(row.duration_sum)
        entry.errorCount += num(row.error_count)
        entry.estimatedUsageCount += num(row.estimated_usage_count)
      }
    }

    return [...byBot.values()]
      .map((entry): BotMetricsBotLeaderboardRow => {
        const promptDenom = entry.inputTokens + entry.cacheReadTokens + entry.cacheWriteTokens
        return {
          botId: entry.botId,
          botName: entry.botName,
          requestCount: entry.requestCount,
          turnCount: entry.turnIds.size,
          directTokens: entry.directTokens,
          directKnownCostUsd: entry.directKnownCostUsd,
          directUnknownCostCount: entry.directUnknownCostCount,
          delegatedTokens: entry.delegatedTokens,
          delegatedKnownCostUsd: entry.delegatedKnownCostUsd,
          delegatedRequestCount: entry.delegatedRequestCount,
          delegatedUnknownCostCount: entry.delegatedUnknownCostCount,
          inclusiveTokens: entry.directTokens + entry.delegatedTokens,
          inclusiveKnownCostUsd: entry.directKnownCostUsd + entry.delegatedKnownCostUsd,
          inclusiveRequestCount: entry.requestCount + entry.delegatedRequestCount,
          inclusiveUnknownCostCount: entry.directUnknownCostCount + entry.delegatedUnknownCostCount,
          cacheHitRate: promptDenom > 0 ? entry.cacheReadTokens / promptDenom : null,
          avgLatencyMs: entry.requestCount > 0 ? entry.durationSum / entry.requestCount : null,
          errorRate: entry.requestCount > 0 ? entry.errorCount / entry.requestCount : null,
          estimatedUsageCount: entry.estimatedUsageCount,
        }
      })
      .sort(
        (a, b) =>
          b.directKnownCostUsd - a.directKnownCostUsd ||
          b.directTokens - a.directTokens ||
          b.requestCount - a.requestCount ||
          a.botName.localeCompare(b.botName),
      )
  }

  function queryModelLeaderboard(filter: BotMetricsFilter): BotMetricsModelLeaderboardRow[] {
    const fromMs = Math.floor(filter.from)
    const toMs = Math.floor(filter.to)
    const { rawFrom, useRollupsBeforeRaw, rollupToExclusive } = resolveRawSplit(fromMs, toMs, 'day')

    const byKey = new Map<
      string,
      {
        provider: string
        model: string
        api: string
        requestCount: number
        totalTokens: number
        inputTokens: number
        outputTokens: number
        cacheReadTokens: number
        cacheWriteTokens: number
        knownCostUsd: number
        unknownCostCount: number
        durationSum: number
        errorCount: number
        estimatedUsageCount: number
      }
    >()

    const addRow = (row: Record<string, unknown>, isRollup: boolean) => {
      const provider = cleanStr(row.provider) || 'unknown'
      const model = cleanStr(row.model) || 'unknown'
      const api = cleanStr(row.api) || ''
      const key = `${provider}\0${model}\0${api}`
      let entry = byKey.get(key)
      if (!entry) {
        entry = {
          provider,
          model,
          api,
          requestCount: 0,
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          knownCostUsd: 0,
          unknownCostCount: 0,
          durationSum: 0,
          errorCount: 0,
          estimatedUsageCount: 0,
        }
        byKey.set(key, entry)
      }
      entry.requestCount += num(isRollup ? row.request_count : row.request_count)
      entry.totalTokens += num(row.total_tokens)
      entry.inputTokens += num(row.input_tokens)
      entry.outputTokens += num(row.output_tokens)
      entry.cacheReadTokens += num(row.cache_read_tokens)
      entry.cacheWriteTokens += num(row.cache_write_tokens)
      entry.knownCostUsd += num(row.known_cost_usd)
      entry.unknownCostCount += num(row.unknown_cost_count)
      entry.durationSum += num(row.duration_sum)
      entry.errorCount += num(row.error_count)
      entry.estimatedUsageCount += num(row.estimated_usage_count)
    }

    if (rawFrom <= toMs) {
      const { clause, params } = buildExchangeWhere(filter, 'e', rawFrom, toMs)
      const rows = db
        .prepare(
          `SELECT
             COALESCE(e.provider, '') AS provider,
             COALESCE(e.model, '') AS model,
             COALESCE(e.api, '') AS api,
             COUNT(*) AS request_count,
             COALESCE(SUM(e.total_tokens), 0) AS total_tokens,
             COALESCE(SUM(e.input_tokens), 0) AS input_tokens,
             COALESCE(SUM(e.output_tokens), 0) AS output_tokens,
             COALESCE(SUM(e.cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(e.cache_write_tokens), 0) AS cache_write_tokens,
             COALESCE(SUM(CASE WHEN e.total_cost_usd IS NOT NULL THEN e.total_cost_usd ELSE 0 END), 0) AS known_cost_usd,
             COALESCE(SUM(CASE WHEN e.cost_source = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_cost_count,
             COALESCE(SUM(e.duration_ms), 0) AS duration_sum,
             COALESCE(SUM(CASE WHEN e.status = 'error' THEN 1 ELSE 0 END), 0) AS error_count,
             COALESCE(SUM(CASE WHEN e.usage_source != 'provider' THEN 1 ELSE 0 END), 0) AS estimated_usage_count
           FROM bot_ai_exchange_metrics e
           WHERE ${clause}
           GROUP BY COALESCE(e.provider, ''), COALESCE(e.model, ''), COALESCE(e.api, '')`,
        )
        .all(...params)
      for (const r of rows) addRow(r, false)
    }

    if (useRollupsBeforeRaw && fromMs < rollupToExclusive) {
      const { clause, params } = buildRollupWhere(filter, 'day', floorToDayBucket(fromMs), rollupToExclusive)
      const rows = db
        .prepare(
          `SELECT
             provider, model, api,
             COALESCE(SUM(exchange_count), 0) AS request_count,
             COALESCE(SUM(total_tokens), 0) AS total_tokens,
             COALESCE(SUM(input_tokens), 0) AS input_tokens,
             COALESCE(SUM(output_tokens), 0) AS output_tokens,
             COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
             COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
             COALESCE(SUM(known_cost_usd), 0) AS known_cost_usd,
             COALESCE(SUM(unknown_cost_count), 0) AS unknown_cost_count,
             COALESCE(SUM(duration_ms_sum), 0) AS duration_sum,
             COALESCE(SUM(error_count), 0) AS error_count,
             COALESCE(SUM(estimated_usage_count), 0) AS estimated_usage_count
           FROM bot_metrics_rollups
           WHERE ${clause}
           GROUP BY provider, model, api`,
        )
        .all(...params)
      for (const r of rows) addRow(r, true)
    }

    return [...byKey.values()]
      .map((entry): BotMetricsModelLeaderboardRow => {
        const promptDenom = entry.inputTokens + entry.cacheReadTokens + entry.cacheWriteTokens
        const allUnknown = entry.requestCount > 0 && entry.unknownCostCount >= entry.requestCount
        return {
          provider: entry.provider,
          model: entry.model,
          api: entry.api,
          requestCount: entry.requestCount,
          totalTokens: entry.totalTokens,
          inputTokens: entry.inputTokens,
          outputTokens: entry.outputTokens,
          cacheReadTokens: entry.cacheReadTokens,
          knownCostUsd: entry.knownCostUsd,
          unknownCostCount: entry.unknownCostCount,
          costPerRequestUsd: entry.requestCount > 0 && !allUnknown ? entry.knownCostUsd / entry.requestCount : null,
          tokensPerRequest: entry.requestCount > 0 ? entry.totalTokens / entry.requestCount : null,
          cacheHitRate: promptDenom > 0 ? entry.cacheReadTokens / promptDenom : null,
          avgLatencyMs: entry.requestCount > 0 ? entry.durationSum / entry.requestCount : null,
          errorRate: entry.requestCount > 0 ? entry.errorCount / entry.requestCount : null,
          estimatedUsageCount: entry.estimatedUsageCount,
        }
      })
      .sort(
        (a, b) =>
          b.knownCostUsd - a.knownCostUsd ||
          b.totalTokens - a.totalTokens ||
          b.requestCount - a.requestCount ||
          a.model.localeCompare(b.model),
      )
  }

  function queryCauseBreakdown(filter: BotMetricsFilter): BotMetricsCauseBreakdownRow[] {
    const fromMs = Math.floor(filter.from)
    const toMs = Math.floor(filter.to)
    const { rawFrom, useRollupsBeforeRaw, rollupToExclusive } = resolveRawSplit(fromMs, toMs, 'day')

    const byCause = new Map<
      BotTurnCauseKind,
      {
        causeKind: BotTurnCauseKind
        turnCount: number
        requestCount: number
        totalTokens: number
        knownCostUsd: number
        unknownCostCount: number
        depthWeightedSum: number
      }
    >()

    const ensureCause = (raw: unknown) => {
      const ck: BotTurnCauseKind = isBotTurnCauseKind(raw) ? raw : 'system'
      let entry = byCause.get(ck)
      if (!entry) {
        entry = {
          causeKind: ck,
          turnCount: 0,
          requestCount: 0,
          totalTokens: 0,
          knownCostUsd: 0,
          unknownCostCount: 0,
          depthWeightedSum: 0,
        }
        byCause.set(ck, entry)
      }
      return entry
    }

    if (rawFrom <= toMs) {
      const { clause, params } = buildExchangeWhere(filter, 'e', rawFrom, toMs)
      const rows = db
        .prepare(
          `SELECT
             e.cause_kind,
             COUNT(DISTINCT e.turn_id) AS turn_count,
             COUNT(*) AS request_count,
             COALESCE(SUM(e.total_tokens), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN e.total_cost_usd IS NOT NULL THEN e.total_cost_usd ELSE 0 END), 0) AS known_cost_usd,
             COALESCE(SUM(CASE WHEN e.cost_source = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_cost_count,
             COALESCE(SUM(e.delegation_depth), 0) AS depth_sum
           FROM bot_ai_exchange_metrics e
           WHERE ${clause}
           GROUP BY e.cause_kind`,
        )
        .all(...params)
      for (const r of rows) {
        const entry = ensureCause(r.cause_kind)
        entry.turnCount += num(r.turn_count)
        entry.requestCount += num(r.request_count)
        entry.totalTokens += num(r.total_tokens)
        entry.knownCostUsd += num(r.known_cost_usd)
        entry.unknownCostCount += num(r.unknown_cost_count)
        entry.depthWeightedSum += num(r.depth_sum)
      }
    }

    if (useRollupsBeforeRaw && fromMs < rollupToExclusive) {
      const { clause, params } = buildRollupWhere(filter, 'day', floorToDayBucket(fromMs), rollupToExclusive)
      const rows = db
        .prepare(
          `SELECT
             cause_kind,
             COALESCE(SUM(exchange_count), 0) AS request_count,
             COALESCE(SUM(total_tokens), 0) AS total_tokens,
             COALESCE(SUM(known_cost_usd), 0) AS known_cost_usd,
             COALESCE(SUM(unknown_cost_count), 0) AS unknown_cost_count,
             COALESCE(SUM(delegation_depth * exchange_count), 0) AS depth_sum
           FROM bot_metrics_rollups
           WHERE ${clause}
           GROUP BY cause_kind`,
        )
        .all(...params)
      for (const r of rows) {
        const entry = ensureCause(r.cause_kind)
        entry.requestCount += num(r.request_count)
        entry.totalTokens += num(r.total_tokens)
        entry.knownCostUsd += num(r.known_cost_usd)
        entry.unknownCostCount += num(r.unknown_cost_count)
        entry.depthWeightedSum += num(r.depth_sum)
      }
    }

    return [...byCause.values()]
      .map((entry): BotMetricsCauseBreakdownRow => ({
        causeKind: entry.causeKind,
        turnCount: entry.turnCount,
        requestCount: entry.requestCount,
        totalTokens: entry.totalTokens,
        knownCostUsd: entry.knownCostUsd,
        unknownCostCount: entry.unknownCostCount,
        avgDelegationDepth: entry.requestCount > 0 ? entry.depthWeightedSum / entry.requestCount : 0,
      }))
      .sort(
        (a, b) =>
          b.knownCostUsd - a.knownCostUsd ||
          b.totalTokens - a.totalTokens ||
          b.requestCount - a.requestCount ||
          a.causeKind.localeCompare(b.causeKind),
      )
  }

  function queryEdges(filter: BotMetricsFilter): BotMetricsEdgeRow[] {
    const fromMs = Math.floor(filter.from)
    const toMs = Math.floor(filter.to)
    const { rawFrom, useRollupsBeforeRaw, rollupToExclusive } = resolveRawSplit(fromMs, toMs, 'day')

    const byEdge = new Map<
      string,
      {
        parentBotId: string
        parentBotName: string
        childBotId: string
        childBotName: string
        causeKind: BotTurnCauseKind
        turnCount: number
        requestCount: number
        totalTokens: number
        knownCostUsd: number
        unknownCostCount: number
        depthWeightedSum: number
      }
    >()

    const upsertEdge = (row: Record<string, unknown>, isRollup: boolean) => {
      const parentBotId = cleanStr(row.parent_bot_id)
      const childBotId = cleanStr(row.child_bot_id)
      if (!parentBotId || !childBotId) return
      const causeKind: BotTurnCauseKind = isBotTurnCauseKind(row.cause_kind) ? row.cause_kind : 'system'
      const key = `${parentBotId}\0${childBotId}\0${causeKind}`
      let entry = byEdge.get(key)
      if (!entry) {
        entry = {
          parentBotId,
          parentBotName: cleanStr(row.parent_bot_name) || parentBotId,
          childBotId,
          childBotName: cleanStr(row.child_bot_name) || childBotId,
          causeKind,
          turnCount: 0,
          requestCount: 0,
          totalTokens: 0,
          knownCostUsd: 0,
          unknownCostCount: 0,
          depthWeightedSum: 0,
        }
        byEdge.set(key, entry)
      }
      entry.turnCount += isRollup ? 0 : num(row.turn_count)
      entry.requestCount += num(row.request_count)
      entry.totalTokens += num(row.total_tokens)
      entry.knownCostUsd += num(row.known_cost_usd)
      entry.unknownCostCount += num(row.unknown_cost_count)
      entry.depthWeightedSum += num(row.depth_sum)
    }

    if (rawFrom <= toMs) {
      const { clause, params } = buildExchangeWhere(filter, 'e', rawFrom, toMs)
      const rows = db
        .prepare(
          `SELECT
             e.parent_bot_id,
             COALESCE(NULLIF(pb.name, ''), NULLIF(t.parent_bot_name, ''), e.parent_bot_id) AS parent_bot_name,
             e.bot_id AS child_bot_id,
             COALESCE(NULLIF(cb.name, ''), NULLIF(e.bot_name, ''), e.bot_id) AS child_bot_name,
             e.cause_kind,
             COUNT(DISTINCT e.turn_id) AS turn_count,
             COUNT(*) AS request_count,
             COALESCE(SUM(e.total_tokens), 0) AS total_tokens,
             COALESCE(SUM(CASE WHEN e.total_cost_usd IS NOT NULL THEN e.total_cost_usd ELSE 0 END), 0) AS known_cost_usd,
             COALESCE(SUM(CASE WHEN e.cost_source = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_cost_count,
             COALESCE(SUM(e.delegation_depth), 0) AS depth_sum
           FROM bot_ai_exchange_metrics e
           LEFT JOIN bot_turns t ON t.turn_id = e.turn_id
           LEFT JOIN bots pb ON pb.id = e.parent_bot_id
           LEFT JOIN bots cb ON cb.id = e.bot_id
           WHERE ${clause}
             AND e.parent_bot_id IS NOT NULL
             AND e.parent_bot_id != ''
           GROUP BY e.parent_bot_id, e.bot_id, e.cause_kind`,
        )
        .all(...params)
      for (const r of rows) upsertEdge(r, false)
    }

    if (useRollupsBeforeRaw && fromMs < rollupToExclusive) {
      const { clause, params } = buildRollupWhere(filter, 'day', floorToDayBucket(fromMs), rollupToExclusive, 'r')
      const rows = db
        .prepare(
          `SELECT
             r.parent_bot_id,
             COALESCE(NULLIF(pb.name, ''), r.parent_bot_id) AS parent_bot_name,
             r.bot_id AS child_bot_id,
             COALESCE(NULLIF(cb.name, ''), NULLIF(r.bot_name, ''), r.bot_id) AS child_bot_name,
             r.cause_kind,
             COALESCE(SUM(r.exchange_count), 0) AS request_count,
             COALESCE(SUM(r.total_tokens), 0) AS total_tokens,
             COALESCE(SUM(r.known_cost_usd), 0) AS known_cost_usd,
             COALESCE(SUM(r.unknown_cost_count), 0) AS unknown_cost_count,
             COALESCE(SUM(r.delegation_depth * r.exchange_count), 0) AS depth_sum
           FROM bot_metrics_rollups r
           LEFT JOIN bots pb ON pb.id = r.parent_bot_id
           LEFT JOIN bots cb ON cb.id = r.bot_id
           WHERE ${clause}
             AND r.parent_bot_id != ''
           GROUP BY r.parent_bot_id, r.bot_id, r.cause_kind`,
        )
        .all(...params)
      for (const r of rows) upsertEdge(r, true)
    }

    return [...byEdge.values()]
      .map((entry): BotMetricsEdgeRow => ({
        parentBotId: entry.parentBotId,
        parentBotName: entry.parentBotName,
        childBotId: entry.childBotId,
        childBotName: entry.childBotName,
        causeKind: entry.causeKind,
        turnCount: entry.turnCount,
        requestCount: entry.requestCount,
        totalTokens: entry.totalTokens,
        knownCostUsd: entry.knownCostUsd,
        unknownCostCount: entry.unknownCostCount,
        avgDepth: entry.requestCount > 0 ? entry.depthWeightedSum / entry.requestCount : 1,
      }))
      .sort(
        (a, b) =>
          b.knownCostUsd - a.knownCostUsd ||
          b.totalTokens - a.totalTokens ||
          b.requestCount - a.requestCount,
      )
  }

  function queryFilterOptions(): BotMetricsFilterOptions {
    const botsMap = new Map<string, string>()
    for (const r of db.prepare('SELECT id, name FROM bots ORDER BY name COLLATE NOCASE ASC').all()) {
      const id = cleanStr(r.id)
      if (id) botsMap.set(id, cleanStr(r.name) || id)
    }
    for (const r of db.prepare('SELECT DISTINCT bot_id, bot_name FROM bot_ai_exchange_metrics').all()) {
      const id = cleanStr(r.bot_id)
      if (id && !botsMap.has(id)) botsMap.set(id, cleanStr(r.bot_name) || id)
    }
    for (const r of db.prepare('SELECT DISTINCT bot_id, bot_name FROM bot_metrics_rollups').all()) {
      const id = cleanStr(r.bot_id)
      if (id && !botsMap.has(id)) botsMap.set(id, cleanStr(r.bot_name) || id)
    }
    for (const r of db.prepare('SELECT DISTINCT bot_id, bot_name FROM bot_tool_call_metrics').all()) {
      const id = cleanStr(r.bot_id)
      if (id && !botsMap.has(id)) botsMap.set(id, cleanStr(r.bot_name) || id)
    }
    for (const r of db.prepare('SELECT DISTINCT bot_id, bot_name FROM bot_skill_usage_metrics').all()) {
      const id = cleanStr(r.bot_id)
      if (id && !botsMap.has(id)) botsMap.set(id, cleanStr(r.bot_name) || id)
    }

    const collectDistinct = (col: string): string[] => {
      const set = new Set<string>()
      for (const r of db.prepare(`SELECT DISTINCT ${col} AS v FROM bot_ai_exchange_metrics WHERE ${col} IS NOT NULL AND ${col} != ''`).all()) {
        const v = cleanStr(r.v)
        if (v) set.add(v)
      }
      for (const r of db.prepare(`SELECT DISTINCT ${col} AS v FROM bot_metrics_rollups WHERE ${col} IS NOT NULL AND ${col} != ''`).all()) {
        const v = cleanStr(r.v)
        if (v) set.add(v)
      }
      return [...set].sort((a, b) => a.localeCompare(b))
    }

    const triggerKinds = collectDistinct('trigger_kind').filter(isBotRootTriggerKind)
    const causeKinds = collectDistinct('cause_kind').filter(isBotTurnCauseKind)
    const maxRawDepth = num(db.prepare('SELECT COALESCE(MAX(delegation_depth), 0) AS d FROM bot_ai_exchange_metrics').get()?.d)
    const maxRollupDepth = num(db.prepare('SELECT COALESCE(MAX(delegation_depth), 0) AS d FROM bot_metrics_rollups').get()?.d)

    return {
      bots: [...botsMap.entries()]
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      providers: collectDistinct('provider'),
      models: collectDistinct('model'),
      apis: collectDistinct('api'),
      reasoningLevels: collectDistinct('reasoning_level'),
      sources: collectDistinct('source'),
      triggerKinds,
      causeKinds,
      maxDelegationDepth: Math.max(maxRawDepth, maxRollupDepth),
    }
  }

  const toolSkillStore = createBotToolSkillMetricsSubStore(db, queryFilterOptions)

  return {
    startTurn(input) {
      return withTransaction(db, () => ensureTurnAndTraceInTx(input))
    },

    recordTurnSteer(turnId, at = Date.now()) {
      if (!turnId.trim()) return false
      const res = stmtBumpTurnSteer.run(Math.floor(at), turnId.trim())
      return Number(res.changes) > 0
    },

    incrementTurnToolCalls(turnId, delta = 1, at = Date.now()) {
      const id = turnId.trim()
      const amount = Math.max(1, Math.floor(delta))
      if (!id) return false
      return withTransaction(db, () => {
        const row = stmtGetTurnForBump.get(id)
        if (!row) return false
        const ts = Math.floor(at)
        stmtBumpTurnToolCalls.run(amount, ts, id)
        stmtBumpTraceToolCalls.run(amount, ts, cleanStr(row.trace_id))
        return true
      })
    },

    finishTurn(input) {
      const id = input.turnId.trim()
      if (!id) return false
      return withTransaction(db, () => {
        const row = stmtGetTurnForBump.get(id)
        if (!row) return false
        const finishedAt = Math.floor(input.finishedAt)
        const startedAt = num(row.started_at)
        const durationMs = Math.max(0, finishedAt - startedAt)
        stmtFinishTurn.run(
          finishedAt,
          durationMs,
          input.status,
          input.errorCategory?.trim() || null,
          sanitizeErrorMessage(input.errorMessage),
          finishedAt,
          id,
        )
        refreshTraceStatusInTx(cleanStr(row.trace_id), finishedAt)
        return true
      })
    },

    markInterruptedTurns(nowMs = Date.now()) {
      const ts = Math.floor(nowMs)
      return withTransaction(db, () => {
        const turnRes = stmtMarkInterruptedTurns.run(ts, ts, ts)
        stmtMarkInterruptedTraces.run(ts, ts)
        return Number(turnRes.changes)
      })
    },

    recordExchangeMetric(input) {
      return withTransaction(db, () => {
        const createdAt = Math.floor(input.createdAt)
        const completedAt = Math.max(createdAt, Math.floor(input.completedAt))
        const durationMs = Math.max(0, Math.round(input.durationMs))
        const httpAttemptCount = Math.max(1, Math.floor(input.httpAttemptCount))
        const messageCount = Math.max(0, Math.floor(input.messageCount))
        const toolCount = Math.max(0, Math.floor(input.toolCount))
        const depth = Math.max(0, Math.floor(input.delegationDepth))
        const botName = input.botName.trim() || input.botId
        const parentTurnId = input.parentTurnId?.trim() || null
        const parentBotId = input.parentBotId?.trim() || null
        const errorMessage = sanitizeErrorMessage(input.errorMessage)
        const errorCategory = input.errorCategory?.trim() || null

        const insertRes = stmtInsertExchangeIgnore.run(
          input.exchangeId,
          input.botId,
          botName,
          input.traceId,
          input.turnId,
          parentTurnId,
          parentBotId,
          input.causeKind,
          input.triggerKind,
          depth,
          input.source || 'chat',
          input.provider?.trim() || null,
          input.model?.trim() || null,
          input.api?.trim() || null,
          input.reasoningLevel?.trim() || null,
          input.status,
          createdAt,
          completedAt,
          durationMs,
          httpAttemptCount,
          messageCount,
          toolCount,
          errorCategory,
          errorMessage,
          Math.max(0, Math.round(input.inputTokens)),
          Math.max(0, Math.round(input.outputTokens)),
          Math.max(0, Math.round(input.cacheReadTokens)),
          Math.max(0, Math.round(input.cacheWriteTokens)),
          Math.max(0, Math.round(input.reasoningTokens)),
          Math.max(0, Math.round(input.totalTokens)),
          input.usageSource,
          input.inputCostUsd,
          input.outputCostUsd,
          input.cacheReadCostUsd,
          input.cacheWriteCostUsd,
          input.totalCostUsd,
          input.costSource,
          input.currency ?? 'USD',
        )

        if (Number(insertRes.changes) === 0) {
          return { inserted: false }
        }

        // Ensure turn + trace exist (idempotent; covers standalone helper calls too).
        ensureTurnAndTraceInTx({
          turnId: input.turnId,
          traceId: input.traceId,
          parentTurnId,
          parentBotId,
          parentBotName: input.parentBotName ?? null,
          botId: input.botId,
          botName,
          causeKind: input.causeKind,
          causeRef: input.causeRef ?? null,
          triggerKind: input.triggerKind,
          delegationDepth: depth,
          rootBotId: input.rootBotId ?? input.botId,
          rootBotName: input.rootBotName ?? botName,
          startedAt: createdAt,
        })

        const isError = input.status === 'error' ? 1 : 0
        const isAborted = input.status === 'aborted' ? 1 : 0
        const isOk = input.status === 'ok' ? 1 : 0
        const isRetry = httpAttemptCount > 1 ? 1 : 0
        const retryExtraAttempts = Math.max(0, httpAttemptCount - 1)
        const knownCost = input.totalCostUsd ?? 0
        const unknownCostInc = input.costSource === 'unknown' ? 1 : 0
        const estUsageInc = input.usageSource !== 'provider' ? 1 : 0

        const inTok = Math.max(0, Math.round(input.inputTokens))
        const outTok = Math.max(0, Math.round(input.outputTokens))
        const crTok = Math.max(0, Math.round(input.cacheReadTokens))
        const cwTok = Math.max(0, Math.round(input.cacheWriteTokens))
        const reasTok = Math.max(0, Math.round(input.reasoningTokens))
        const totTok = Math.max(0, Math.round(input.totalTokens))

        stmtAccumulateTurnFromExchange.run(
          isError,
          retryExtraAttempts,
          inTok,
          outTok,
          crTok,
          cwTok,
          reasTok,
          totTok,
          input.inputCostUsd,
          input.inputCostUsd,
          input.outputCostUsd,
          input.outputCostUsd,
          input.cacheReadCostUsd,
          input.cacheReadCostUsd,
          input.cacheWriteCostUsd,
          input.cacheWriteCostUsd,
          input.totalCostUsd,
          input.totalCostUsd,
          knownCost,
          unknownCostInc,
          estUsageInc,
          completedAt,
          input.turnId,
        )

        stmtAccumulateTraceFromExchange.run(
          inTok,
          outTok,
          crTok,
          cwTok,
          reasTok,
          totTok,
          knownCost,
          unknownCostInc,
          estUsageInc,
          completedAt,
          input.traceId,
        )

        // Update both hourly and daily rollups atomically.
        const rollupDims = [
          input.botId,
          botName,
          input.provider?.trim() || '',
          input.model?.trim() || '',
          input.api?.trim() || '',
          input.reasoningLevel?.trim() || '',
          input.source || 'chat',
          input.triggerKind,
          input.causeKind,
          depth,
          parentBotId || '',
        ] as const

        const rollupVals = [
          isOk,
          isError,
          isAborted,
          isRetry,
          httpAttemptCount,
          durationMs,
          inTok,
          outTok,
          crTok,
          cwTok,
          reasTok,
          totTok,
          estUsageInc,
          knownCost,
          input.inputCostUsd ?? 0,
          input.outputCostUsd ?? 0,
          input.cacheReadCostUsd ?? 0,
          input.cacheWriteCostUsd ?? 0,
          unknownCostInc,
          completedAt,
        ] as const

        stmtUpsertRollup.run('hour', floorToHourBucket(createdAt), ...rollupDims, ...rollupVals)
        stmtUpsertRollup.run('day', floorToDayBucket(createdAt), ...rollupDims, ...rollupVals)

        return { inserted: true }
      })
    },

    recordToolCallMetric(input) {
      return toolSkillStore.recordToolCallMetric(input)
    },

    recordTurnOfferedTools(input) {
      return toolSkillStore.recordTurnOfferedTools(input)
    },

    recordSkillUsageMetric(input) {
      return toolSkillStore.recordSkillUsageMetric(input)
    },

    pruneMetrics(options = {}) {
      const nowMs = Math.floor(options.now ?? Date.now())
      const rawRetentionMs = Math.max(0, Math.floor(options.rawRetentionMs ?? BOT_METRICS_RAW_RETENTION_MS))
      const rollupRetentionMs = Math.max(0, Math.floor(options.rollupRetentionMs ?? BOT_METRICS_ROLLUP_RETENTION_MS))

      return withTransaction(db, () => {
        const rawCutoff = nowMs - rawRetentionMs
        const rollupCutoff = nowMs - rollupRetentionMs
        const rawExchanges = rawRetentionMs > 0 ? Number(stmtPruneRawExchanges.run(rawCutoff).changes) : 0
        const rawTurns = rawRetentionMs > 0 ? Number(stmtPruneRawTurns.run(rawCutoff).changes) : 0
        const rawTraces = rawRetentionMs > 0 ? Number(stmtPruneRawTraces.run(rawCutoff).changes) : 0
        const rollups = rollupRetentionMs > 0 ? Number(stmtPruneRollups.run(rollupCutoff).changes) : 0
        const tsPruned = toolSkillStore.pruneInTx(rawCutoff, rollupCutoff, rawRetentionMs > 0, rollupRetentionMs > 0)
        return { rawExchanges, rawTurns, rawTraces, rollups, ...tsPruned }
      })
    },

    queryToolsDashboard(query, options = {}) {
      return toolSkillStore.queryToolsDashboard(query, {
        recordingEnabled: options.recordingEnabled,
        now: options.now,
        knownTools: options.knownTools,
        filterOptions: queryFilterOptions(),
      })
    },

    querySkillsDashboard(query, options = {}) {
      return toolSkillStore.querySkillsDashboard(query, {
        recordingEnabled: options.recordingEnabled,
        now: options.now,
        filterOptions: queryFilterOptions(),
      })
    },

    queryDashboard(query, options = {}) {
      const nowMs = Math.floor(options.now ?? Date.now())
      const fromMs = Math.floor(Math.min(query.from, query.to))
      const toMs = Math.floor(Math.max(query.from, query.to))
      const filter: BotMetricsFilter = { ...query, from: fromMs, to: toMs }
      const resolvedBucket = resolveAutoTimeBucket(fromMs, toMs, query.bucket ?? 'auto')
      const groupBy: BotMetricsSeriesGroupBy = query.groupBy ?? 'bot'

      const kpis = computeKpisForRange(filter)
      let comparison: BotMetricsComparison | null = null
      if (query.compare) {
        const compRange =
          query.compare.mode === 'custom'
            ? { from: Math.floor(Math.min(query.compare.from, query.compare.to)), to: Math.floor(Math.max(query.compare.from, query.compare.to)) }
            : computePreviousComparisonRange(fromMs, toMs)
        const prevKpis = computeKpisForRange({ ...filter, from: compRange.from, to: compRange.to })
        comparison = {
          from: compRange.from,
          to: compRange.to,
          kpis: prevKpis,
          deltas: {
            knownCostUsd: computeDelta(kpis.knownCostUsd, prevKpis.knownCostUsd),
            totalTokens: computeDelta(kpis.totalTokens, prevKpis.totalTokens),
            requestCount: computeDelta(kpis.requestCount, prevKpis.requestCount),
            turnCount: computeDelta(kpis.turnCount, prevKpis.turnCount),
            rootTraceCount: computeDelta(kpis.rootTraceCount, prevKpis.rootTraceCount),
            costPerTurnUsd: computeDelta(kpis.costPerTurnUsd, prevKpis.costPerTurnUsd),
            latencyP50Ms: computeDelta(kpis.latencyP50Ms, prevKpis.latencyP50Ms),
            errorRate: computeDelta(kpis.errorRate, prevKpis.errorRate),
            delegatedTokenShare: computeDelta(kpis.delegatedTokenShare, prevKpis.delegatedTokenShare),
          },
        }
      }

      return {
        degraded: false,
        degradedMessage: null,
        recordingEnabled: options.recordingEnabled ?? true,
        resolvedBucket,
        groupBy,
        kpis,
        comparison,
        timeSeries: queryTimeSeries(filter, resolvedBucket, groupBy),
        botLeaderboard: queryBotLeaderboard(filter),
        modelLeaderboard: queryModelLeaderboard(filter),
        causeBreakdown: queryCauseBreakdown(filter),
        edges: queryEdges(filter),
        filterOptions: queryFilterOptions(),
        generatedAt: nowMs,
      }
    },

    listTraces(query) {
      const fromMs = Math.floor(Math.min(query.from, query.to))
      const toMs = Math.floor(Math.max(query.from, query.to))
      const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)))
      const offset = Math.max(0, Math.floor(query.offset ?? 0))
      const filter: BotMetricsFilter = { ...query, from: fromMs, to: toMs }
      const { clause, params } = buildExchangeWhere(filter, 'e', fromMs, toMs)

      const countRow = db
        .prepare(`SELECT COUNT(DISTINCT e.trace_id) AS total FROM bot_ai_exchange_metrics e WHERE ${clause}`)
        .get(...params)
      const total = num(countRow?.total)
      if (total === 0) {
        return { degraded: false, traces: [], total: 0, limit, offset, hasMore: false }
      }

      const traceRows = db
        .prepare(
          `SELECT
             tr.trace_id,
             tr.root_turn_id,
             tr.root_bot_id,
             COALESCE(NULLIF(rb.name, ''), NULLIF(tr.root_bot_name, ''), tr.root_bot_id) AS root_bot_name,
             tr.trigger_kind,
             tr.root_cause_kind,
             tr.root_cause_ref,
             tr.started_at,
             tr.finished_at,
             tr.status,
             tr.turn_count,
             tr.max_depth,
             tr.tool_call_count,
             COALESCE(SUM(e.total_tokens), 0) AS inclusive_tokens,
             COALESCE(SUM(CASE WHEN e.total_cost_usd IS NOT NULL THEN e.total_cost_usd ELSE 0 END), 0) AS inclusive_cost_usd,
             COALESCE(SUM(CASE WHEN e.delegation_depth = 0 THEN e.total_tokens ELSE 0 END), 0) AS direct_root_tokens,
             COALESCE(SUM(CASE WHEN e.delegation_depth = 0 AND e.total_cost_usd IS NOT NULL THEN e.total_cost_usd ELSE 0 END), 0) AS direct_root_cost_usd,
             COUNT(e.exchange_id) AS exchange_count,
             COALESCE(SUM(CASE WHEN e.cost_source = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown_cost_count,
             COALESCE(SUM(CASE WHEN e.usage_source != 'provider' THEN 1 ELSE 0 END), 0) AS estimated_usage_count
           FROM bot_traces tr
           JOIN bot_ai_exchange_metrics e ON e.trace_id = tr.trace_id
           LEFT JOIN bots rb ON rb.id = tr.root_bot_id
           WHERE tr.trace_id IN (SELECT DISTINCT e2.trace_id FROM bot_ai_exchange_metrics e2 WHERE ${clause.replace(/\be\./g, 'e2.')})
             ${filter.includeHelpers === false ? "AND e.source = 'chat'" : ''}
           GROUP BY tr.trace_id
           ORDER BY tr.started_at DESC, tr.trace_id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...params, limit, offset)

      const traces: BotMetricsTraceSummary[] = traceRows.map((row) => {
        const startedAt = num(row.started_at)
        const finishedAt = nullableNum(row.finished_at)
        const turnCount = Math.max(1, num(row.turn_count))
        return {
          traceId: cleanStr(row.trace_id),
          rootTurnId: nullableStr(row.root_turn_id),
          rootBotId: cleanStr(row.root_bot_id),
          rootBotName: cleanStr(row.root_bot_name),
          triggerKind: isBotRootTriggerKind(row.trigger_kind) ? row.trigger_kind : 'system',
          rootCauseKind: isBotTurnCauseKind(row.root_cause_kind) ? row.root_cause_kind : 'system',
          rootCauseRef: nullableStr(row.root_cause_ref),
          startedAt,
          finishedAt,
          durationMs: finishedAt !== null ? Math.max(0, finishedAt - startedAt) : 0,
          status: normalizeStatus(row.status),
          turnCount,
          delegatedTurnCount: Math.max(0, turnCount - 1),
          maxDepth: num(row.max_depth),
          exchangeCount: num(row.exchange_count),
          toolCallCount: num(row.tool_call_count),
          directRootTokens: num(row.direct_root_tokens),
          directRootKnownCostUsd: num(row.direct_root_cost_usd),
          inclusiveTokens: num(row.inclusive_tokens),
          inclusiveKnownCostUsd: num(row.inclusive_cost_usd),
          unknownCostCount: num(row.unknown_cost_count),
          estimatedUsageCount: num(row.estimated_usage_count),
        }
      })

      return {
        degraded: false,
        traces,
        total,
        limit,
        offset,
        hasMore: offset + traces.length < total,
      }
    },

    getTraceDetail(traceId, options = {}) {
      const id = traceId.trim()
      if (!id) return null
      const trRow = db
        .prepare(
          `SELECT tr.*, COALESCE(NULLIF(rb.name, ''), NULLIF(tr.root_bot_name, ''), tr.root_bot_id) AS resolved_root_bot_name
           FROM bot_traces tr
           LEFT JOIN bots rb ON rb.id = tr.root_bot_id
           WHERE tr.trace_id = ?`,
        )
        .get(id)
      if (!trRow) return null

      const turnRows = db
        .prepare(
          `SELECT
             t.*,
             COALESCE(NULLIF(b.name, ''), NULLIF(t.bot_name, ''), t.bot_id) AS resolved_bot_name,
             COALESCE(NULLIF(pb.name, ''), NULLIF(t.parent_bot_name, ''), t.parent_bot_id) AS resolved_parent_bot_name
           FROM bot_turns t
           LEFT JOIN bots b ON b.id = t.bot_id
           LEFT JOIN bots pb ON pb.id = t.parent_bot_id
           WHERE t.trace_id = ?
           ORDER BY t.started_at ASC, t.turn_id ASC`,
        )
        .all(id)

      const includeHelpers = options.includeHelpers !== false
      const exRows = db
        .prepare(
          `SELECT
             e.*,
             CASE WHEN ex.id IS NOT NULL THEN 1 ELSE 0 END AS has_retained_exchange
           FROM bot_ai_exchange_metrics e
           LEFT JOIN bot_ai_exchanges ex ON ex.id = e.exchange_id
           WHERE e.trace_id = ?
             ${includeHelpers ? '' : "AND e.source = 'chat'"}
           ORDER BY e.created_at ASC, e.exchange_id ASC`,
        )
        .all(id)

      const exchangesByTurn = new Map<string, BotMetricsTurnExchangeRef[]>()
      const directByTurn = new Map<
        string,
        {
          tokens: number
          inTok: number
          outTok: number
          crTok: number
          cwTok: number
          knownCost: number
          unknownCount: number
          estCount: number
          errorCount: number
        }
      >()

      for (const r of exRows) {
        const tId = cleanStr(r.turn_id)
        const ref: BotMetricsTurnExchangeRef = {
          exchangeId: cleanStr(r.exchange_id),
          source: (cleanStr(r.source) || 'chat') as BotAiExchangeSource,
          provider: nullableStr(r.provider),
          model: nullableStr(r.model),
          status: (r.status === 'error' || r.status === 'aborted' ? r.status : 'ok') as BotAiExchangeStatus,
          createdAt: num(r.created_at),
          durationMs: num(r.duration_ms),
          totalTokens: num(r.total_tokens),
          usageSource: normalizeUsageSource(r.usage_source),
          totalCostUsd: nullableNum(r.total_cost_usd),
          costSource: normalizeCostSource(r.cost_source),
          hasRetainedExchange: num(r.has_retained_exchange) !== 0,
        }
        const list = exchangesByTurn.get(tId) ?? []
        list.push(ref)
        exchangesByTurn.set(tId, list)

        const acc = directByTurn.get(tId) ?? {
          tokens: 0,
          inTok: 0,
          outTok: 0,
          crTok: 0,
          cwTok: 0,
          knownCost: 0,
          unknownCount: 0,
          estCount: 0,
          errorCount: 0,
        }
        acc.tokens += num(r.total_tokens)
        acc.inTok += num(r.input_tokens)
        acc.outTok += num(r.output_tokens)
        acc.crTok += num(r.cache_read_tokens)
        acc.cwTok += num(r.cache_write_tokens)
        acc.knownCost += nullableNum(r.total_cost_usd) ?? 0
        if (r.cost_source === 'unknown') acc.unknownCount += 1
        if (r.usage_source !== 'provider') acc.estCount += 1
        if (r.status === 'error') acc.errorCount += 1
        directByTurn.set(tId, acc)
      }

      const nodesById = new Map<string, BotMetricsTurnNode>()
      for (const row of turnRows) {
        const turnId = cleanStr(row.turn_id)
        const exList = exchangesByTurn.get(turnId) ?? []
        const dir = directByTurn.get(turnId)
        const causeKind: BotTurnCauseKind = isBotTurnCauseKind(row.cause_kind) ? row.cause_kind : 'system'
        const causeRef = nullableStr(row.cause_ref)
        const cliAgentId = causeKind === 'cli_agent_watch' ? extractCliAgentIdFromCauseRef(causeRef) : null
        nodesById.set(turnId, {
          turnId,
          traceId: id,
          parentTurnId: nullableStr(row.parent_turn_id),
          parentBotId: nullableStr(row.parent_bot_id),
          parentBotName: nullableStr(row.resolved_parent_bot_name),
          botId: cleanStr(row.bot_id),
          botName: cleanStr(row.resolved_bot_name),
          causeKind,
          causeRef,
          triggerKind: isBotRootTriggerKind(row.trigger_kind) ? row.trigger_kind : 'system',
          delegationDepth: num(row.delegation_depth),
          startedAt: num(row.started_at),
          finishedAt: nullableNum(row.finished_at),
          durationMs: num(row.duration_ms),
          status: normalizeStatus(row.status),
          steerCount: num(row.steer_count),
          toolCallCount: num(row.tool_call_count),
          exchangeCount: exList.length,
          errorCount: dir?.errorCount ?? num(row.error_count),
          errorCategory: nullableStr(row.error_category),
          errorMessage: nullableStr(row.error_message),
          directTokens: dir?.tokens ?? 0,
          directInputTokens: dir?.inTok ?? 0,
          directOutputTokens: dir?.outTok ?? 0,
          directCacheReadTokens: dir?.crTok ?? 0,
          directCacheWriteTokens: dir?.cwTok ?? 0,
          directKnownCostUsd: dir?.knownCost ?? 0,
          directUnknownCostCount: dir?.unknownCount ?? 0,
          directEstimatedUsageCount: dir?.estCount ?? 0,
          inclusiveExchangeCount: exList.length,
          inclusiveTokens: dir?.tokens ?? 0,
          inclusiveKnownCostUsd: dir?.knownCost ?? 0,
          inclusiveUnknownCostCount: dir?.unknownCount ?? 0,
          inclusiveEstimatedUsageCount: dir?.estCount ?? 0,
          ...(cliAgentId ? { cliAgentId } : {}),
          exchanges: exList,
          children: [],
        })
      }

      // Attach children to parents (cycle-safe; any orphan becomes a root).
      const roots: BotMetricsTurnNode[] = []
      const attached = new Set<string>()
      for (const node of nodesById.values()) {
        if (node.parentTurnId && node.parentTurnId !== node.turnId && nodesById.has(node.parentTurnId)) {
          // Check cycle before attaching.
          let anc: string | null = node.parentTurnId
          let createsCycle = false
          const seen = new Set<string>([node.turnId])
          while (anc) {
            if (seen.has(anc)) {
              createsCycle = true
              break
            }
            seen.add(anc)
            anc = nodesById.get(anc)?.parentTurnId ?? null
          }
          if (!createsCycle) {
            nodesById.get(node.parentTurnId)!.children.push(node)
            attached.add(node.turnId)
            continue
          }
        }
        roots.push(node)
      }

      // Bottom-up inclusive aggregation: every node counted exactly once.
      const visitedForTotals = new Set<string>()
      const computeInclusive = (node: BotMetricsTurnNode): void => {
        if (visitedForTotals.has(node.turnId)) return
        visitedForTotals.add(node.turnId)
        let incExchanges = node.exchangeCount
        let incTokens = node.directTokens
        let incCost = node.directKnownCostUsd
        let incUnknown = node.directUnknownCostCount
        let incEst = node.directEstimatedUsageCount
        for (const child of node.children) {
          computeInclusive(child)
          incExchanges += child.inclusiveExchangeCount
          incTokens += child.inclusiveTokens
          incCost += child.inclusiveKnownCostUsd
          incUnknown += child.inclusiveUnknownCostCount
          incEst += child.inclusiveEstimatedUsageCount
        }
        node.inclusiveExchangeCount = incExchanges
        node.inclusiveTokens = incTokens
        node.inclusiveKnownCostUsd = incCost
        node.inclusiveUnknownCostCount = incUnknown
        node.inclusiveEstimatedUsageCount = incEst
      }
      for (const root of roots) computeInclusive(root)

      let totalDirectRootTokens = 0
      let totalDirectRootCost = 0
      let totalInclusiveTokens = 0
      let totalInclusiveCost = 0
      let totalUnknown = 0
      let totalEst = 0
      let totalExchanges = 0
      let totalToolCalls = 0
      let maxDepth = 0
      for (const node of nodesById.values()) {
        totalInclusiveTokens += node.directTokens
        totalInclusiveCost += node.directKnownCostUsd
        totalUnknown += node.directUnknownCostCount
        totalEst += node.directEstimatedUsageCount
        totalExchanges += node.exchangeCount
        totalToolCalls += node.toolCallCount
        maxDepth = Math.max(maxDepth, node.delegationDepth)
        if (node.delegationDepth === 0) {
          totalDirectRootTokens += node.directTokens
          totalDirectRootCost += node.directKnownCostUsd
        }
      }

      const startedAt = num(trRow.started_at)
      const finishedAt = nullableNum(trRow.finished_at)
      const trace: BotMetricsTraceSummary = {
        traceId: id,
        rootTurnId: nullableStr(trRow.root_turn_id),
        rootBotId: cleanStr(trRow.root_bot_id),
        rootBotName: cleanStr(trRow.resolved_root_bot_name),
        triggerKind: isBotRootTriggerKind(trRow.trigger_kind) ? trRow.trigger_kind : 'system',
        rootCauseKind: isBotTurnCauseKind(trRow.root_cause_kind) ? trRow.root_cause_kind : 'system',
        rootCauseRef: nullableStr(trRow.root_cause_ref),
        startedAt,
        finishedAt,
        durationMs: finishedAt !== null ? Math.max(0, finishedAt - startedAt) : 0,
        status: normalizeStatus(trRow.status),
        turnCount: nodesById.size,
        delegatedTurnCount: Math.max(0, nodesById.size - roots.length),
        maxDepth,
        exchangeCount: totalExchanges,
        toolCallCount: totalToolCalls,
        directRootTokens: totalDirectRootTokens,
        directRootKnownCostUsd: totalDirectRootCost,
        inclusiveTokens: totalInclusiveTokens,
        inclusiveKnownCostUsd: totalInclusiveCost,
        unknownCostCount: totalUnknown,
        estimatedUsageCount: totalEst,
      }

      return {
        trace,
        roots,
        totalNodes: nodesById.size,
      }
    },
  }
}
