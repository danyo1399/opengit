/**
 * Shared correlation/causation lineage model, lightweight AI usage/cost
 * normalization, retention/bucket helpers, and Bots Dashboard DTOs.
 *
 * Pure module free of Node, Electron, and DOM APIs so it can be shared between
 * main-process services, Desktop renderer, and tests.
 */
import type { BotAiExchangeSource, BotAiExchangeStatus } from './botAiExchanges'
import { generateUuidV7 } from './uuid'

/** Default retention window for raw exchange/turn/trace metric rows (90 days). */
export const BOT_METRICS_RAW_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000

/** Default retention window for hourly/daily rollup rows (2 years / 730 days). */
export const BOT_METRICS_ROLLUP_RETENTION_MS = 730 * 24 * 60 * 60 * 1_000

/** Maximum stored character length for bounded causation refs in metrics. */
export const BOT_METRICS_MAX_CAUSE_REF_CHARS = 160

/** Maximum stored character length for redacted error messages in metrics. */
export const BOT_METRICS_MAX_ERROR_CHARS = 240

export const BOT_TURN_CAUSE_KINDS = [
  'user_prompt',
  'bot_message',
  'sub_bot_settle',
  'routine',
  'background_job',
  'cli_agent_watch',
  'queued_followup',
  'steer',
  'system',
] as const

export type BotTurnCauseKind = (typeof BOT_TURN_CAUSE_KINDS)[number]

export const BOT_ROOT_TRIGGER_KINDS = [
  'user',
  'routine',
  'background_job',
  'cli_agent_watch',
  'system',
] as const

export type BotRootTriggerKind = (typeof BOT_ROOT_TRIGGER_KINDS)[number]

export type BotTurnStatus = 'running' | 'succeeded' | 'failed' | 'aborted' | 'interrupted'

export type BotMetricUsageSource = 'provider' | 'estimated' | 'partial'

export type BotMetricCostSource = 'provider' | 'model_price' | 'unknown'

export const BOT_METRIC_SOURCES = ['chat', 'compaction', 'image_description'] as const
export type BotMetricExchangeSource = (typeof BOT_METRIC_SOURCES)[number]

export const BOT_METRICS_DATE_PRESETS = ['today', '24h', '7d', '30d', '90d', 'custom'] as const
export type BotMetricsDatePreset = (typeof BOT_METRICS_DATE_PRESETS)[number]

export const BOT_METRICS_TIME_BUCKETS = ['auto', 'hour', 'day', 'week', 'month'] as const
export type BotMetricsTimeBucket = (typeof BOT_METRICS_TIME_BUCKETS)[number]
export type BotMetricsResolvedTimeBucket = Exclude<BotMetricsTimeBucket, 'auto'>

export const BOT_METRICS_GROUP_BY_OPTIONS = ['bot', 'model', 'cause', 'trigger'] as const
export type BotMetricsSeriesGroupBy = (typeof BOT_METRICS_GROUP_BY_OPTIONS)[number]

const VALID_CAUSE_KIND_SET: ReadonlySet<string> = new Set(BOT_TURN_CAUSE_KINDS)
const VALID_TRIGGER_KIND_SET: ReadonlySet<string> = new Set(BOT_ROOT_TRIGGER_KINDS)

export function isBotTurnCauseKind(value: unknown): value is BotTurnCauseKind {
  return typeof value === 'string' && VALID_CAUSE_KIND_SET.has(value)
}

export function isBotRootTriggerKind(value: unknown): value is BotRootTriggerKind {
  return typeof value === 'string' && VALID_TRIGGER_KIND_SET.has(value)
}

/**
 * Correlation and causation metadata carried across queues, durable inbox items,
 * routine runs, background jobs, and CLI agent watches BEFORE the target turn starts.
 */
export interface BotQueuedLineage {
  traceId: string
  parentTurnId: string | null
  parentBotId?: string | null
  parentBotName?: string | null
  causeKind: BotTurnCauseKind
  causeRef: string | null
  triggerKind: BotRootTriggerKind
  delegationDepth: number
  rootBotId?: string | null
  rootBotName?: string | null
}

/**
 * Correlation and causation metadata for one active or completed bot turn.
 * All assistant tool-loop exchanges, compactions, retries, and steers within the turn
 * share `traceId` and `turnId`.
 */
export interface BotTurnLineage extends BotQueuedLineage {
  turnId: string
}

/**
 * Lightweight live notification pushed over the event bus (`bot.metrics` -> `bots:metrics`)
 * when a bot exchange metric or turn status is persisted.
 */
export interface BotMetricsUpdatedEvent {
  botId: string
  traceId: string
  turnId: string
  at: number
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/g

/** Sanitize and bound a causation reference string so metrics never store unbounded/raw text. */
export function sanitizeCauseRef(raw: string | null | undefined, maxChars = BOT_METRICS_MAX_CAUSE_REF_CHARS): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return null
  return cleaned.length > maxChars ? `${cleaned.slice(0, Math.max(1, maxChars - 1))}…` : cleaned
}

/** Create fresh root turn lineage for a root user/routine/system trigger. */
export function createRootLineage(input: {
  botId: string
  botName?: string | null
  causeKind: BotTurnCauseKind
  triggerKind: BotRootTriggerKind
  causeRef?: string | null
  traceId?: string | null
  turnId?: string | null
  now?: number
}): BotTurnLineage {
  const ts = input.now ?? Date.now()
  const traceId = input.traceId?.trim() || generateUuidV7(ts)
  const turnId = input.turnId?.trim() || generateUuidV7(ts)
  const cleanName = input.botName?.trim() || input.botId
  return {
    traceId,
    turnId,
    parentTurnId: null,
    parentBotId: null,
    parentBotName: null,
    causeKind: input.causeKind,
    causeRef: sanitizeCauseRef(input.causeRef),
    triggerKind: input.triggerKind,
    delegationDepth: 0,
    rootBotId: input.botId,
    rootBotName: cleanName,
  }
}

/** Derive queued child lineage from a parent turn's lineage for delegated work. */
export function createChildQueuedLineage(input: {
  parent: BotTurnLineage | null | undefined
  parentBotId?: string | null
  parentBotName?: string | null
  causeKind: BotTurnCauseKind
  causeRef?: string | null
  fallbackTriggerKind?: BotRootTriggerKind
  now?: number
}): BotQueuedLineage {
  const ts = input.now ?? Date.now()
  if (input.parent && input.parent.traceId && input.parent.turnId) {
    return {
      traceId: input.parent.traceId,
      parentTurnId: input.parent.turnId,
      parentBotId: input.parentBotId?.trim() || input.parent.rootBotId || null,
      parentBotName: input.parentBotName?.trim() || input.parent.rootBotName || null,
      causeKind: input.causeKind,
      causeRef: sanitizeCauseRef(input.causeRef),
      triggerKind: input.parent.triggerKind,
      delegationDepth: Math.max(0, Math.floor(input.parent.delegationDepth)) + 1,
      rootBotId: input.parent.rootBotId ?? input.parentBotId ?? null,
      rootBotName: input.parent.rootBotName ?? input.parentBotName ?? null,
    }
  }
  const triggerKind = input.fallbackTriggerKind ?? 'system'
  return {
    traceId: generateUuidV7(ts),
    parentTurnId: null,
    parentBotId: input.parentBotId?.trim() || null,
    parentBotName: input.parentBotName?.trim() || null,
    causeKind: input.causeKind,
    causeRef: sanitizeCauseRef(input.causeRef),
    triggerKind,
    delegationDepth: input.parentBotId ? 1 : 0,
    rootBotId: input.parentBotId?.trim() || null,
    rootBotName: input.parentBotName?.trim() || null,
  }
}

/** Materialize a fresh `turnId` when a queued item with lineage begins execution. */
export function materializeTurnLineage(
  queued: BotQueuedLineage | null | undefined,
  fallback: {
    botId: string
    botName?: string | null
    causeKind: BotTurnCauseKind
    triggerKind: BotRootTriggerKind
    causeRef?: string | null
    now?: number
  },
): BotTurnLineage {
  const ts = fallback.now ?? Date.now()
  if (!queued || !queued.traceId.trim()) {
    return createRootLineage({
      botId: fallback.botId,
      botName: fallback.botName,
      causeKind: fallback.causeKind,
      triggerKind: fallback.triggerKind,
      causeRef: fallback.causeRef,
      now: ts,
    })
  }
  const cleanName = fallback.botName?.trim() || fallback.botId
  return {
    traceId: queued.traceId.trim(),
    turnId: generateUuidV7(ts),
    parentTurnId: queued.parentTurnId?.trim() || null,
    parentBotId: queued.parentBotId?.trim() || null,
    parentBotName: queued.parentBotName?.trim() || null,
    causeKind: isBotTurnCauseKind(queued.causeKind) ? queued.causeKind : fallback.causeKind,
    causeRef: sanitizeCauseRef(queued.causeRef ?? fallback.causeRef),
    triggerKind: isBotRootTriggerKind(queued.triggerKind) ? queued.triggerKind : fallback.triggerKind,
    delegationDepth:
      typeof queued.delegationDepth === 'number' && Number.isFinite(queued.delegationDepth) && queued.delegationDepth >= 0
        ? Math.floor(queued.delegationDepth)
        : queued.parentTurnId
          ? 1
          : 0,
    rootBotId: queued.rootBotId?.trim() || fallback.botId,
    rootBotName: queued.rootBotName?.trim() || cleanName,
  }
}

/** Safely parse persisted JSON or plain object into a validated `BotQueuedLineage`. */
export function parseBotQueuedLineage(raw: unknown): BotQueuedLineage | undefined {
  let obj: Record<string, unknown> | null = null
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>
      }
    } catch {
      return undefined
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>
  }
  if (!obj) return undefined
  const traceId = typeof obj.traceId === 'string' ? obj.traceId.trim() : ''
  if (!traceId) return undefined
  const parentTurnId = typeof obj.parentTurnId === 'string' && obj.parentTurnId.trim() ? obj.parentTurnId.trim() : null
  const parentBotId = typeof obj.parentBotId === 'string' && obj.parentBotId.trim() ? obj.parentBotId.trim() : null
  const parentBotName = typeof obj.parentBotName === 'string' && obj.parentBotName.trim() ? obj.parentBotName.trim() : null
  const causeKind: BotTurnCauseKind = isBotTurnCauseKind(obj.causeKind) ? obj.causeKind : 'system'
  const triggerKind: BotRootTriggerKind = isBotRootTriggerKind(obj.triggerKind) ? obj.triggerKind : 'system'
  const delegationDepth =
    typeof obj.delegationDepth === 'number' && Number.isFinite(obj.delegationDepth) && obj.delegationDepth >= 0
      ? Math.floor(obj.delegationDepth)
      : parentTurnId
        ? 1
        : 0
  const rootBotId = typeof obj.rootBotId === 'string' && obj.rootBotId.trim() ? obj.rootBotId.trim() : null
  const rootBotName = typeof obj.rootBotName === 'string' && obj.rootBotName.trim() ? obj.rootBotName.trim() : null
  return {
    traceId,
    parentTurnId,
    ...(parentBotId ? { parentBotId } : {}),
    ...(parentBotName ? { parentBotName } : {}),
    causeKind,
    causeRef: sanitizeCauseRef(typeof obj.causeRef === 'string' ? obj.causeRef : null),
    triggerKind,
    delegationDepth,
    ...(rootBotId ? { rootBotId } : {}),
    ...(rootBotName ? { rootBotName } : {}),
  }
}

// ============================================================================
// Usage & Cost Normalization
// ============================================================================

/** Per-1M-token USD pricing rates from model catalog metadata. */
export interface ModelPricingRates {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface NormalizedExchangeUsageAndCost {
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
  currency: 'USD'
}

function nonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.round(value)
}

function nonNegFloat(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return value
}

/** True when model pricing rates contain at least one known positive rate. */
export function hasKnownModelPricing(rates: ModelPricingRates | null | undefined): rates is ModelPricingRates {
  if (!rates) return false
  const i = nonNegFloat(rates.input) ?? 0
  const o = nonNegFloat(rates.output) ?? 0
  const cr = nonNegFloat(rates.cacheRead) ?? 0
  const cw = nonNegFloat(rates.cacheWrite) ?? 0
  return i > 0 || o > 0 || cr > 0 || cw > 0
}

/**
 * Normalize provider-reported usage and cost into exact token & USD metrics.
 *
 * Rules:
 * - Provider token counts are preferred; missing input/output fall back to
 *   estimated `chars/4` counts and flag `usageSource` as `'estimated'` or `'partial'`.
 * - Provider-reported cost (`usage.cost.totalFromProvider === true`, or explicit
 *   provider cost fields) is preferred (`costSource: 'provider'`).
 * - Otherwise, if model pricing metadata has known rates (`hasKnownModelPricing`),
 *   compute USD cost from per-1M rates (or use SDK catalog cost if already computed
 *   from non-zero catalog rates) with `costSource: 'model_price'`.
 * - For unpriced/custom models with no provider-reported cost, NEVER fabricate zero:
 *   return `costSource: 'unknown'` and `null` cost columns.
 */
export function normalizeExchangeUsageAndCost(input: {
  rawUsage: unknown
  requestEstTokens: number
  responseEstTokens: number
  modelPricing?: ModelPricingRates | null
}): NormalizedExchangeUsageAndCost {
  const rec =
    input.rawUsage && typeof input.rawUsage === 'object' && !Array.isArray(input.rawUsage)
      ? (input.rawUsage as Record<string, unknown>)
      : null

  const rawInput = rec ? nonNegInt(rec.input ?? rec.input_tokens ?? rec.prompt_tokens) : null
  const rawOutput = rec ? nonNegInt(rec.output ?? rec.output_tokens ?? rec.completion_tokens) : null
  const rawCacheRead = rec
    ? nonNegInt(rec.cacheRead ?? rec.cache_read_input_tokens ?? rec.cached_tokens)
    : null
  const rawCacheWrite = rec
    ? nonNegInt(rec.cacheWrite ?? rec.cache_creation_input_tokens)
    : null
  const rawReasoning = rec
    ? nonNegInt(rec.reasoning ?? rec.reasoning_tokens)
    : null
  const rawTotal = rec ? nonNegInt(rec.totalTokens ?? rec.total_tokens) : null

  const estIn = Math.max(0, Math.round(Number.isFinite(input.requestEstTokens) ? input.requestEstTokens : 0))
  const estOut = Math.max(0, Math.round(Number.isFinite(input.responseEstTokens) ? input.responseEstTokens : 0))

  // Detect whether provider actually reported usage (note: Pi initializes empty usage to all zeros when provider omitted usage).
  const hasAnyPositiveProviderUsage =
    (rawInput !== null && rawInput > 0) ||
    (rawOutput !== null && rawOutput > 0) ||
    (rawCacheRead !== null && rawCacheRead > 0) ||
    (rawCacheWrite !== null && rawCacheWrite > 0) ||
    (rawTotal !== null && rawTotal > 0)

  let inputTokens: number
  let outputTokens: number
  let cacheReadTokens: number
  let cacheWriteTokens: number
  let reasoningTokens: number
  let totalTokens: number
  let usageSource: BotMetricUsageSource

  if (hasAnyPositiveProviderUsage) {
    const hasInput = rawInput !== null && (rawInput > 0 || (rawCacheRead ?? 0) > 0 || (rawCacheWrite ?? 0) > 0 || estIn === 0)
    const hasOutput = rawOutput !== null && (rawOutput > 0 || estOut === 0)

    inputTokens = hasInput ? (rawInput ?? 0) : estIn
    outputTokens = hasOutput ? (rawOutput ?? 0) : estOut
    cacheReadTokens = rawCacheRead ?? 0
    cacheWriteTokens = rawCacheWrite ?? 0
    reasoningTokens = rawReasoning ?? 0

    if (hasInput && hasOutput) {
      usageSource = 'provider'
      const computedSum = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
      totalTokens = rawTotal !== null && rawTotal >= computedSum ? rawTotal : computedSum
    } else {
      usageSource = 'partial'
      totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
    }
  } else {
    inputTokens = estIn
    outputTokens = estOut
    cacheReadTokens = 0
    cacheWriteTokens = 0
    reasoningTokens = 0
    totalTokens = inputTokens + outputTokens
    usageSource = 'estimated'
  }

  // Cost resolution
  const costObj =
    rec?.cost && typeof rec.cost === 'object' && !Array.isArray(rec.cost)
      ? (rec.cost as Record<string, unknown>)
      : null
  const providerExplicitTotal =
    costObj && costObj.totalFromProvider === true
      ? nonNegFloat(costObj.total)
      : rec && typeof rec.cost === 'number'
        ? nonNegFloat(rec.cost)
        : null

  if (providerExplicitTotal !== null) {
    const cIn = costObj ? nonNegFloat(costObj.input) : null
    const cOut = costObj ? nonNegFloat(costObj.output) : null
    const cCr = costObj ? nonNegFloat(costObj.cacheRead) : null
    const cCw = costObj ? nonNegFloat(costObj.cacheWrite) : null
    const hasNonZeroBreakdown = (cIn ?? 0) > 0 || (cOut ?? 0) > 0 || (cCr ?? 0) > 0 || (cCw ?? 0) > 0
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
      usageSource,
      inputCostUsd: hasNonZeroBreakdown ? cIn : null,
      outputCostUsd: hasNonZeroBreakdown ? cOut : null,
      cacheReadCostUsd: hasNonZeroBreakdown ? cCr : null,
      cacheWriteCostUsd: hasNonZeroBreakdown ? cCw : null,
      totalCostUsd: providerExplicitTotal,
      costSource: 'provider',
      currency: 'USD',
    }
  }

  if (hasKnownModelPricing(input.modelPricing)) {
    // If Pi SDK already computed catalog costs (including tier pricing / 1h cache writes) and provider tokens were used, prefer those;
    // otherwise compute directly from per-1M model pricing rates.
    const sdkTotal = costObj && usageSource === 'provider' ? nonNegFloat(costObj.total) : null
    if (sdkTotal !== null && sdkTotal > 0) {
      const cIn = nonNegFloat(costObj?.input) ?? (input.modelPricing.input / 1_000_000) * inputTokens
      const cOut = nonNegFloat(costObj?.output) ?? (input.modelPricing.output / 1_000_000) * outputTokens
      const cCr = nonNegFloat(costObj?.cacheRead) ?? (input.modelPricing.cacheRead / 1_000_000) * cacheReadTokens
      const cCw = nonNegFloat(costObj?.cacheWrite) ?? (input.modelPricing.cacheWrite / 1_000_000) * cacheWriteTokens
      return {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        totalTokens,
        usageSource,
        inputCostUsd: cIn,
        outputCostUsd: cOut,
        cacheReadCostUsd: cCr,
        cacheWriteCostUsd: cCw,
        totalCostUsd: sdkTotal,
        costSource: 'model_price',
        currency: 'USD',
      }
    }
    const cIn = (input.modelPricing.input / 1_000_000) * inputTokens
    const cOut = (input.modelPricing.output / 1_000_000) * outputTokens
    const cCr = (input.modelPricing.cacheRead / 1_000_000) * cacheReadTokens
    const cCw = (input.modelPricing.cacheWrite / 1_000_000) * cacheWriteTokens
    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens,
      usageSource,
      inputCostUsd: cIn,
      outputCostUsd: cOut,
      cacheReadCostUsd: cCr,
      cacheWriteCostUsd: cCw,
      totalCostUsd: cIn + cOut + cCr + cCw,
      costSource: 'model_price',
      currency: 'USD',
    }
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    usageSource,
    inputCostUsd: null,
    outputCostUsd: null,
    cacheReadCostUsd: null,
    cacheWriteCostUsd: null,
    totalCostUsd: null,
    costSource: 'unknown',
    currency: 'USD',
  }
}

/** Categorize an AI request failure without storing secrets or prompts. */
export function classifyMetricErrorCategory(
  status: BotAiExchangeStatus,
  httpStatus: number | null | undefined,
  errorText: string | null | undefined,
): string | null {
  if (status === 'ok') return null
  if (status === 'aborted') return 'aborted'
  if (typeof httpStatus === 'number') {
    if (httpStatus === 401 || httpStatus === 403) return 'auth'
    if (httpStatus === 429) return 'rate_limit'
    if (httpStatus === 408 || httpStatus === 504) return 'timeout'
    if (httpStatus >= 500) return 'server_error'
    if (httpStatus >= 400) return 'client_error'
  }
  const lower = (errorText ?? '').toLowerCase()
  if (!lower) return 'unknown'
  if (lower.includes('timeout') || lower.includes('timed out')) return 'timeout'
  if (lower.includes('rate limit') || lower.includes('429') || lower.includes('too many requests')) return 'rate_limit'
  if (lower.includes('unauthorized') || lower.includes('401') || lower.includes('api key') || lower.includes('forbidden')) return 'auth'
  if (lower.includes('fetch failed') || lower.includes('econnrefused') || lower.includes('network') || lower.includes('could not be reached')) return 'network'
  if (lower.includes('context') && (lower.includes('length') || lower.includes('limit') || lower.includes('window'))) return 'context_length'
  if (lower.includes('abort') || lower.includes('cancel')) return 'aborted'
  return 'provider_error'
}

// ============================================================================
// Time Bucket & Date Range Helpers
// ============================================================================

const HOUR_MS = 60 * 60 * 1_000
const DAY_MS = 24 * HOUR_MS

export function floorToHourBucket(epochMs: number): number {
  return Math.floor(epochMs / HOUR_MS) * HOUR_MS
}

export function floorToDayBucket(epochMs: number): number {
  const d = new Date(epochMs)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
}

export function floorToWeekBucket(epochMs: number): number {
  const d = new Date(epochMs)
  const day = d.getUTCDay() // 0 = Sun, 1 = Mon
  const diffToMonday = (day + 6) % 7
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMonday)
}

export function floorToMonthBucket(epochMs: number): number {
  const d = new Date(epochMs)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)
}

export function floorToTimeBucket(epochMs: number, bucket: BotMetricsResolvedTimeBucket): number {
  switch (bucket) {
    case 'hour':
      return floorToHourBucket(epochMs)
    case 'day':
      return floorToDayBucket(epochMs)
    case 'week':
      return floorToWeekBucket(epochMs)
    case 'month':
      return floorToMonthBucket(epochMs)
  }
}

export function resolveAutoTimeBucket(fromMs: number, toMs: number, requested: BotMetricsTimeBucket): BotMetricsResolvedTimeBucket {
  if (requested !== 'auto') return requested
  const span = Math.max(0, toMs - fromMs)
  if (span <= 3 * DAY_MS) return 'hour'
  if (span <= 90 * DAY_MS) return 'day'
  if (span <= 365 * DAY_MS) return 'week'
  return 'month'
}

export function computeDatePresetRange(preset: Exclude<BotMetricsDatePreset, 'custom'>, nowMs: number = Date.now()): { from: number; to: number } {
  const to = nowMs
  switch (preset) {
    case 'today': {
      const d = new Date(nowMs)
      d.setHours(0, 0, 0, 0)
      return { from: d.getTime(), to }
    }
    case '24h':
      return { from: to - DAY_MS, to }
    case '7d':
      return { from: to - 7 * DAY_MS, to }
    case '30d':
      return { from: to - 30 * DAY_MS, to }
    case '90d':
      return { from: to - 90 * DAY_MS, to }
  }
}

export function computePreviousComparisonRange(from: number, to: number): { from: number; to: number } {
  const duration = Math.max(1_000, to - from)
  return { from: from - duration, to: from }
}

// ============================================================================
// Bots Dashboard Query & Response DTOs
// ============================================================================

export interface BotMetricsFilter {
  /** Inclusive start timestamp (epoch ms). */
  from: number
  /** Inclusive end timestamp (epoch ms). */
  to: number
  /** Selected bot IDs (empty or omitted = all bots). */
  botIds?: string[]
  /** Filter by provider ID. */
  provider?: string | null
  /** Filter by model ID. */
  model?: string | null
  /** Filter by API protocol. */
  api?: string | null
  /** Filter by reasoning effort level. */
  reasoningLevel?: string | null
  /** Filter by exchange source (`chat` | `compaction` | `image_description`). */
  source?: BotAiExchangeSource | null
  /** Include helper exchanges (`compaction`, `image_description`). Defaults to `true`. */
  includeHelpers?: boolean
  /** Filter by root trigger kind. */
  triggerKind?: BotRootTriggerKind | null
  /** Filter by turn cause kind. */
  causeKind?: BotTurnCauseKind | null
  /** Filter by parent bot ID (delegation source). */
  parentBotId?: string | null
  /** Filter by child/target bot ID in parent→child relationship. */
  childBotId?: string | null
  /** Filter by exact delegation depth (e.g. `0` for root, `1` for first hop, or `'delegated'` via `minDelegationDepth`). */
  delegationDepth?: number | null
  /** Optional minimum delegation depth (`1` = delegated only). */
  minDelegationDepth?: number | null
}

export interface BotMetricsQuery extends BotMetricsFilter {
  bucket?: BotMetricsTimeBucket
  groupBy?: BotMetricsSeriesGroupBy
  /** Optional comparison period (`previous` equal-length window or explicit `{ from, to }`). */
  compare?: { mode: 'previous' } | { mode: 'custom'; from: number; to: number } | null
}

export interface BotMetricsKpiSummary {
  /** Sum of known USD costs across direct exchanges (never double-counted). */
  knownCostUsd: number
  /** Count of exchanges whose cost is unknown (`costSource === 'unknown'`). */
  unknownCostCount: number
  /** Count of exchanges whose cost was reported directly by the provider. */
  providerCostCount: number
  /** Count of exchanges whose cost was computed from model catalog pricing. */
  modelPriceCostCount: number
  /** True when at least one exchange had unknown cost so total cost is partial or unknown. */
  hasUnknownCost: boolean
  /** Count of exchanges whose token usage used fallback `chars/4` estimates (full or partial). */
  estimatedUsageCount: number
  /** True when at least one exchange used estimated/partial token counts. */
  hasEstimatedUsage: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  requestCount: number
  turnCount: number
  rootTraceCount: number
  /** Cache read tokens / (input + cacheRead + cacheWrite). `null` when denominator is 0. */
  cacheHitRate: number | null
  /** Estimated USD savings from cache reads compared to full input price, when known. */
  cacheSavingsUsd: number | null
  costPerRequestUsd: number | null
  costPerTurnUsd: number | null
  costPerRootTraceUsd: number | null
  tokensPerRequest: number | null
  tokensPerTurn: number | null
  toolCallsPerTurn: number | null
  toolCallCount: number
  latencyP50Ms: number | null
  latencyP95Ms: number | null
  avgDurationMs: number | null
  errorCount: number
  abortCount: number
  retryExchangeCount: number
  errorRate: number | null
  abortRate: number | null
  retryRate: number | null
  /** Direct root-turn (`delegationDepth === 0`) cost vs delegated (`delegationDepth > 0`) cost (exact partition). */
  directRootCostUsd: number
  directRootRequestCount: number
  directRootUnknownCostCount: number
  delegatedCostUsd: number
  delegatedRequestCount: number
  delegatedUnknownCostCount: number
  delegatedCostShare: number | null
  directRootTokens: number
  delegatedTokens: number
  delegatedTokenShare: number | null
  /** Average number of delegated turns per root trace (`(turns - rootTraces) / rootTraces`). */
  avgFanOut: number | null
  /** Average delegation depth across turns (and max observed depth). */
  avgDelegationDepth: number | null
  maxDelegationDepth: number
  /** Whether any part of the queried range fell back to historical rollups beyond raw retention. */
  usedRollups: boolean
}

export interface BotMetricsDelta {
  current: number | null
  previous: number | null
  absolute: number | null
  percent: number | null
}

export interface BotMetricsComparison {
  from: number
  to: number
  kpis: BotMetricsKpiSummary
  deltas: {
    knownCostUsd: BotMetricsDelta
    totalTokens: BotMetricsDelta
    requestCount: BotMetricsDelta
    turnCount: BotMetricsDelta
    rootTraceCount: BotMetricsDelta
    costPerTurnUsd: BotMetricsDelta
    latencyP50Ms: BotMetricsDelta
    errorRate: BotMetricsDelta
    delegatedTokenShare: BotMetricsDelta
  }
}

export interface BotMetricsTimeSeriesSegment {
  key: string
  label: string
  knownCostUsd: number
  unknownCostCount: number
  totalTokens: number
  requestCount: number
}

export interface BotMetricsTimeSeriesBucket {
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
  segments: BotMetricsTimeSeriesSegment[]
}

export interface BotMetricsBotLeaderboardRow {
  botId: string
  botName: string
  requestCount: number
  turnCount: number
  /** Direct work executed by this bot itself (never double-counted across bots). */
  directTokens: number
  directKnownCostUsd: number
  directUnknownCostCount: number
  /** Downstream work triggered by this bot's delegations (descendants in traces). */
  delegatedTokens: number
  delegatedKnownCostUsd: number
  delegatedRequestCount: number
  delegatedUnknownCostCount: number
  /** Inclusive = direct + delegated (shown separately from direct so never double-counted). */
  inclusiveTokens: number
  inclusiveKnownCostUsd: number
  inclusiveRequestCount: number
  inclusiveUnknownCostCount: number
  cacheHitRate: number | null
  avgLatencyMs: number | null
  errorRate: number | null
  estimatedUsageCount: number
}

export interface BotMetricsModelLeaderboardRow {
  provider: string
  model: string
  api: string
  requestCount: number
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  knownCostUsd: number
  unknownCostCount: number
  costPerRequestUsd: number | null
  tokensPerRequest: number | null
  cacheHitRate: number | null
  avgLatencyMs: number | null
  errorRate: number | null
  estimatedUsageCount: number
}

export interface BotMetricsCauseBreakdownRow {
  causeKind: BotTurnCauseKind
  turnCount: number
  requestCount: number
  totalTokens: number
  knownCostUsd: number
  unknownCostCount: number
  avgDelegationDepth: number
}

export interface BotMetricsEdgeRow {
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
  avgDepth: number
}

export interface BotMetricsFilterOptions {
  bots: Array<{ id: string; name: string }>
  providers: string[]
  models: string[]
  apis: string[]
  reasoningLevels: string[]
  sources: string[]
  triggerKinds: BotRootTriggerKind[]
  causeKinds: BotTurnCauseKind[]
  maxDelegationDepth: number
}

export interface BotMetricsDashboardData {
  degraded: boolean
  degradedMessage?: string | null
  recordingEnabled: boolean
  resolvedBucket: BotMetricsResolvedTimeBucket
  groupBy: BotMetricsSeriesGroupBy
  kpis: BotMetricsKpiSummary
  comparison: BotMetricsComparison | null
  timeSeries: BotMetricsTimeSeriesBucket[]
  botLeaderboard: BotMetricsBotLeaderboardRow[]
  modelLeaderboard: BotMetricsModelLeaderboardRow[]
  causeBreakdown: BotMetricsCauseBreakdownRow[]
  edges: BotMetricsEdgeRow[]
  filterOptions: BotMetricsFilterOptions
  generatedAt: number
}

export interface BotMetricsTraceListQuery extends BotMetricsFilter {
  limit?: number
  offset?: number
}

export interface BotMetricsTraceSummary {
  traceId: string
  rootTurnId: string | null
  rootBotId: string
  rootBotName: string
  triggerKind: BotRootTriggerKind
  rootCauseKind: BotTurnCauseKind
  rootCauseRef: string | null
  startedAt: number
  finishedAt: number | null
  durationMs: number
  status: BotTurnStatus
  turnCount: number
  delegatedTurnCount: number
  maxDepth: number
  exchangeCount: number
  toolCallCount: number
  directRootTokens: number
  directRootKnownCostUsd: number
  inclusiveTokens: number
  inclusiveKnownCostUsd: number
  unknownCostCount: number
  estimatedUsageCount: number
}

export interface BotMetricsTraceListResult {
  degraded: boolean
  traces: BotMetricsTraceSummary[]
  total: number
  limit: number
  offset: number
  hasMore: boolean
}

export interface BotMetricsTurnExchangeRef {
  exchangeId: string
  source: BotAiExchangeSource
  provider: string | null
  model: string | null
  status: BotAiExchangeStatus
  createdAt: number
  durationMs: number
  totalTokens: number
  usageSource: BotMetricUsageSource
  totalCostUsd: number | null
  costSource: BotMetricCostSource
  /** True when full payload is still retained in `bot_ai_exchanges` for inspector drill-down. */
  hasRetainedExchange: boolean
}

export interface BotMetricsTurnNode {
  turnId: string
  traceId: string
  parentTurnId: string | null
  parentBotId: string | null
  parentBotName: string | null
  botId: string
  botName: string
  causeKind: BotTurnCauseKind
  causeRef: string | null
  triggerKind: BotRootTriggerKind
  delegationDepth: number
  startedAt: number
  finishedAt: number | null
  durationMs: number
  status: BotTurnStatus
  steerCount: number
  toolCallCount: number
  exchangeCount: number
  errorCount: number
  errorCategory: string | null
  errorMessage: string | null
  /** Direct totals belonging exclusively to this turn. */
  directTokens: number
  directInputTokens: number
  directOutputTokens: number
  directCacheReadTokens: number
  directCacheWriteTokens: number
  directKnownCostUsd: number
  directUnknownCostCount: number
  directEstimatedUsageCount: number
  /** Inclusive totals = this turn's direct totals + all strict descendant turns (each turn counted once). */
  inclusiveExchangeCount: number
  inclusiveTokens: number
  inclusiveKnownCostUsd: number
  inclusiveUnknownCostCount: number
  inclusiveEstimatedUsageCount: number
  /** Optional linked CLI agent session ID extracted when `causeKind === 'cli_agent_watch'`. */
  cliAgentId?: string | null
  exchanges: BotMetricsTurnExchangeRef[]
  children: BotMetricsTurnNode[]
}

export interface BotMetricsTraceDetail {
  trace: BotMetricsTraceSummary
  roots: BotMetricsTurnNode[]
  /** Flattened pre-order node count (for sanity verification and summaries). */
  totalNodes: number
}

// ============================================================================
// Pure Formatting Helpers
// ============================================================================

export function formatUsdCost(
  costUsd: number | null | undefined,
  options?: { hasUnknown?: boolean; unknownCount?: number; totalCount?: number },
): string {
  const unknownAll =
    options?.hasUnknown &&
    options.totalCount !== undefined &&
    options.totalCount > 0 &&
    options.unknownCount !== undefined &&
    options.unknownCount >= options.totalCount
  if (costUsd === null || costUsd === undefined || !Number.isFinite(costUsd) || unknownAll) {
    return 'Unknown'
  }
  const abs = Math.abs(costUsd)
  const sign = costUsd < 0 ? '-' : ''
  let formatted: string
  if (abs === 0) formatted = '$0.00'
  else if (abs < 0.0001) formatted = `${sign}<$0.0001`
  else if (abs < 0.01) formatted = `${sign}$${abs.toFixed(4)}`
  else if (abs < 1) formatted = `${sign}$${abs.toFixed(3)}`
  else formatted = `${sign}$${abs.toFixed(2)}`
  return options?.hasUnknown ? `${formatted}*` : formatted
}

export function formatTokenCount(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) return '—'
  const rounded = Math.round(tokens)
  const abs = Math.abs(rounded)
  if (abs >= 1_000_000) return `${(rounded / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`
  if (abs >= 10_000) return `${(rounded / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  if (abs >= 1_000) return `${(rounded / 1_000).toFixed(2).replace(/\.?0+$/, '')}k`
  return String(rounded)
}

export function formatMetricPercent(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—'
  return `${(ratio * 100).toFixed(1).replace(/\.0$/, '')}%`
}

export function formatMetricLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—'
  const rounded = Math.max(0, Math.round(ms))
  if (rounded < 1_000) return `${rounded}ms`
  if (rounded < 60_000) return `${(rounded / 1_000).toFixed(1)}s`
  const mins = Math.floor(rounded / 60_000)
  const secs = Math.round((rounded % 60_000) / 1_000)
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
}

export function formatCauseKindLabel(causeKind: BotTurnCauseKind | string): string {
  switch (causeKind) {
    case 'user_prompt':
      return 'User prompt'
    case 'bot_message':
      return 'Bot message'
    case 'sub_bot_settle':
      return 'Sub-bot settle'
    case 'routine':
      return 'Routine'
    case 'background_job':
      return 'Background job'
    case 'cli_agent_watch':
      return 'CLI agent watch'
    case 'queued_followup':
      return 'Queued follow-up'
    case 'steer':
      return 'Steer'
    case 'system':
      return 'System'
    default:
      return causeKind.replace(/[_-]+/g, ' ')
  }
}

export function formatTriggerKindLabel(triggerKind: BotRootTriggerKind | string): string {
  switch (triggerKind) {
    case 'user':
      return 'User'
    case 'routine':
      return 'Routine'
    case 'background_job':
      return 'Background job'
    case 'cli_agent_watch':
      return 'CLI agent watch'
    case 'system':
      return 'System'
    default:
      return triggerKind.replace(/[_-]+/g, ' ')
  }
}

/** Extract CLI agent session ID from a `watch:<id>/agent:<cliAgentId>` causeRef when present. */
export function extractCliAgentIdFromCauseRef(causeRef: string | null | undefined): string | null {
  if (!causeRef) return null
  const match = /(?:^|\/)agent:([^\s/,;]+)/.exec(causeRef)
  return match?.[1]?.trim() || null
}

/** Compute a nearest-rank percentile (e.g. 0.5 for p50, 0.95 for p95) on a sorted numeric array. */
export function computePercentile(sortedValues: readonly number[], p: number): number | null {
  if (sortedValues.length === 0) return null
  const clamped = Math.max(0, Math.min(1, p))
  const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil(clamped * sortedValues.length) - 1))
  return sortedValues[idx]
}
