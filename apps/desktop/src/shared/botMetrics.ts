/**
 * Shared correlation/causation lineage model, lightweight AI usage/cost
 * normalization, retention/bucket helpers, and Bots Dashboard DTOs.
 *
 * Pure module free of Node, Electron, and DOM APIs so it can be shared between
 * main-process services, Desktop renderer, and tests.
 */
import type { BotAiExchangeSource, BotAiExchangeStatus } from './botAiExchanges'
import {
  isKnownCacheReportingProvider,
  type BotCacheDiagnosis,
  type BotCacheUsageStatus,
  type BotMetricsCacheAnomalyRow,
} from './botCacheMetrics'
import { formatMcpToolLabel, isMcpToolName, parseMcpToolName } from './mcp'
import { generateUuidV7 } from './uuid'

export * from './botCacheMetrics'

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
  'team_card_watch',
  'team_card_mention',
  'team_card_reminder',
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
  'team_card_watch',
  'team_card_mention',
  'team_card_reminder',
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
  /** Alias/clarity: uncached input tokens equals `inputTokens`. */
  uncachedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Total prompt input tokens: `inputTokens + cacheReadTokens + cacheWriteTokens`. */
  promptInputTokens: number
  reasoningTokens: number
  totalTokens: number
  usageSource: BotMetricUsageSource
  cacheUsageStatus: BotCacheUsageStatus
  /** `cacheReadTokens / promptInputTokens` when `cacheUsageStatus === 'reported'` and `promptInputTokens > 0`, else `null` (N/A). */
  cacheHitRate: number | null
  /** Estimated USD savings from cache reads compared to full uncached input price, including 100%-cached (`inputTokens === 0`) turns. */
  cacheSavingsUsd: number | null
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
  provider?: string | null
  api?: string | null
  /** True when a prior comparable exchange on the exact same `(provider, model, api)` already reported cache metrics. */
  previousSameModelReportedCache?: boolean
}): NormalizedExchangeUsageAndCost {
  const rec =
    input.rawUsage && typeof input.rawUsage === 'object' && !Array.isArray(input.rawUsage)
      ? (input.rawUsage as Record<string, unknown>)
      : null

  const promptDetails =
    rec?.prompt_tokens_details && typeof rec.prompt_tokens_details === 'object' && !Array.isArray(rec.prompt_tokens_details)
      ? (rec.prompt_tokens_details as Record<string, unknown>)
      : null
  const inputDetails =
    rec?.input_tokens_details && typeof rec.input_tokens_details === 'object' && !Array.isArray(rec.input_tokens_details)
      ? (rec.input_tokens_details as Record<string, unknown>)
      : null

  const rawInputRaw = rec
    ? nonNegInt(rec.input ?? rec.input_tokens ?? rec.prompt_tokens ?? rec.promptTokenCount)
    : null
  const rawOutput = rec
    ? nonNegInt(rec.output ?? rec.output_tokens ?? rec.completion_tokens ?? rec.candidatesTokenCount)
    : null
  const rawCacheRead = rec
    ? nonNegInt(
        rec.cacheRead ??
          rec.cache_read_input_tokens ??
          rec.cached_tokens ??
          rec.cachedContentTokenCount ??
          promptDetails?.cached_tokens ??
          inputDetails?.cached_tokens,
      )
    : null
  const rawCacheWrite = rec
    ? nonNegInt(rec.cacheWrite ?? rec.cache_creation_input_tokens)
    : null
  const rawReasoning = rec
    ? nonNegInt(rec.reasoning ?? rec.reasoning_tokens)
    : null
  const rawTotal = rec ? nonNegInt(rec.totalTokens ?? rec.total_tokens ?? rec.totalTokenCount) : null

  // OpenAI Chat (`prompt_tokens` + `prompt_tokens_details.cached_tokens`), OpenAI Responses
  // (`input_tokens` + `input_tokens_details.cached_tokens`), and Gemini (`promptTokenCount` +
  // `cachedContentTokenCount`) report inclusive prompt totals that already include cached tokens,
  // whereas Pi (`rec.input`) and Anthropic (`rec.input_tokens` + `rec.cache_read_input_tokens`)
  // report uncached input tokens exclusively. Subtract `rawCacheRead` only for inclusive wire shapes.
  const isInclusiveWireInput = Boolean(
    rec &&
      rec.input === undefined &&
      rec.cache_read_input_tokens === undefined &&
      rawInputRaw !== null &&
      rawCacheRead !== null &&
      rawCacheRead > 0 &&
      (promptDetails?.cached_tokens !== undefined ||
        inputDetails?.cached_tokens !== undefined ||
        rec.cachedContentTokenCount !== undefined ||
        (rec.prompt_tokens !== undefined && rec.cached_tokens !== undefined)),
  )
  const rawInput =
    isInclusiveWireInput && rawInputRaw !== null && rawCacheRead !== null
      ? Math.max(0, rawInputRaw - rawCacheRead)
      : rawInputRaw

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

  const promptInputTokens = inputTokens + cacheReadTokens + cacheWriteTokens

  const hasExplicitWireCacheField = Boolean(
    rec &&
      ('cache_read_input_tokens' in rec ||
        'cache_creation_input_tokens' in rec ||
        'cached_tokens' in rec ||
        'cachedContentTokenCount' in rec ||
        (promptDetails && 'cached_tokens' in promptDetails) ||
        (inputDetails && 'cached_tokens' in inputDetails)),
  )
  const hasKnownCachePricing = Boolean(
    input.modelPricing && ((nonNegFloat(input.modelPricing.cacheRead) ?? 0) > 0 || (nonNegFloat(input.modelPricing.cacheWrite) ?? 0) > 0),
  )
  // Pi SDK always zero-initializes `cacheRead: 0, cacheWrite: 0` alongside a `cost` sub-object
  // even for priced providers that never report prompt-cache metrics (e.g. Mistral, Groq, Cerebras, Together).
  // Treat `rec.cacheRead` / `rec.cacheWrite` as explicit cache reporting only when `costObj === null`.
  const hasExplicitNumericCacheFields = Boolean(
    rec &&
      costObj === null &&
      (nonNegInt(rec.cacheRead) !== null || nonNegInt(rec.cacheWrite) !== null),
  )

  let cacheUsageStatus: BotCacheUsageStatus
  if (usageSource !== 'provider') {
    cacheUsageStatus = 'estimated'
  } else if (
    cacheReadTokens > 0 ||
    cacheWriteTokens > 0 ||
    hasKnownCachePricing ||
    isKnownCacheReportingProvider(input.provider, input.api) ||
    hasExplicitWireCacheField ||
    hasExplicitNumericCacheFields ||
    input.previousSameModelReportedCache === true
  ) {
    cacheUsageStatus = 'reported'
  } else {
    cacheUsageStatus = 'unavailable'
  }

  const cacheHitRate =
    cacheUsageStatus === 'reported' && promptInputTokens > 0 ? cacheReadTokens / promptInputTokens : null

  const computeCacheSavingsUsd = (
    inCostUsd: number | null,
    crCostUsd: number | null,
  ): number | null => {
    if (cacheReadTokens <= 0) return null
    const pricingInput = nonNegFloat(input.modelPricing?.input)
    if (pricingInput !== null && pricingInput > 0) {
      const fullInputCostForCache = (pricingInput / 1_000_000) * cacheReadTokens
      const pricingCacheRead = nonNegFloat(input.modelPricing?.cacheRead) ?? 0
      const actualCacheReadCost = crCostUsd ?? (pricingCacheRead / 1_000_000) * cacheReadTokens
      const saved = fullInputCostForCache - actualCacheReadCost
      return saved > 0 ? saved : 0
    }
    if (inputTokens > 0 && inCostUsd !== null && crCostUsd !== null) {
      const fullInputCostForCache = (inCostUsd / inputTokens) * cacheReadTokens
      const saved = fullInputCostForCache - crCostUsd
      return saved > 0 ? saved : null
    }
    return null
  }

  if (providerExplicitTotal !== null) {
    const cIn = costObj ? nonNegFloat(costObj.input) : null
    const cOut = costObj ? nonNegFloat(costObj.output) : null
    const cCr = costObj ? nonNegFloat(costObj.cacheRead) : null
    const cCw = costObj ? nonNegFloat(costObj.cacheWrite) : null
    const hasNonZeroBreakdown = (cIn ?? 0) > 0 || (cOut ?? 0) > 0 || (cCr ?? 0) > 0 || (cCw ?? 0) > 0
    const resolvedIn = hasNonZeroBreakdown ? cIn : null
    const resolvedCr = hasNonZeroBreakdown ? cCr : null
    return {
      inputTokens,
      uncachedInputTokens: inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      promptInputTokens,
      reasoningTokens,
      totalTokens,
      usageSource,
      cacheUsageStatus,
      cacheHitRate,
      cacheSavingsUsd: computeCacheSavingsUsd(resolvedIn, resolvedCr),
      inputCostUsd: resolvedIn,
      outputCostUsd: hasNonZeroBreakdown ? cOut : null,
      cacheReadCostUsd: resolvedCr,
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
        uncachedInputTokens: inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        promptInputTokens,
        reasoningTokens,
        totalTokens,
        usageSource,
        cacheUsageStatus,
        cacheHitRate,
        cacheSavingsUsd: computeCacheSavingsUsd(cIn, cCr),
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
      uncachedInputTokens: inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      promptInputTokens,
      reasoningTokens,
      totalTokens,
      usageSource,
      cacheUsageStatus,
      cacheHitRate,
      cacheSavingsUsd: computeCacheSavingsUsd(cIn, cCr),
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
    uncachedInputTokens: inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    promptInputTokens,
    reasoningTokens,
    totalTokens,
    usageSource,
    cacheUsageStatus,
    cacheHitRate,
    cacheSavingsUsd: null,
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
  /** Cache read tokens / prompt input tokens across cache-reporting requests only. `null` (N/A) when denominator is 0. */
  cacheHitRate: number | null
  /** Estimated USD savings from cache reads compared to full input price, when known (including 100%-cached turns). */
  cacheSavingsUsd: number | null
  /** Count of exchanges with `cacheUsageStatus === 'reported'`. */
  cacheReportedRequestCount: number
  /** Count of exchanges with `cacheUsageStatus === 'unavailable'`. */
  cacheUnavailableRequestCount: number
  /** Count of exchanges with `cacheUsageStatus === 'estimated'`. */
  cacheEstimatedRequestCount: number
  /** Count of exchanges flagged as cache anomalies (`isCacheAnomaly === true`). */
  cacheAnomalyCount: number
  /** Prompt input tokens across cache-reporting requests only (denominator of `cacheHitRate`). */
  cacheReportedPromptInputTokens: number
  /** Cache-read tokens across cache-reporting requests only. */
  cacheReportedReadTokens: number
  /** Cache-write tokens across cache-reporting requests only. */
  cacheReportedWriteTokens: number
  /** Uncached input tokens across cache-reporting requests only. */
  cacheReportedUncachedInputTokens: number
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
    cacheHitRate: BotMetricsDelta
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
  cacheReportedRequestCount: number
  cacheUnavailableRequestCount: number
  cacheEstimatedRequestCount: number
  cacheReportedPromptInputTokens: number
  cacheReportedReadTokens: number
  cacheReportedWriteTokens: number
  cacheReportedUncachedInputTokens: number
  cacheHitRate: number | null
  cacheAnomalyCount: number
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
  cacheReportedRequestCount: number
  cacheAnomalyCount: number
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
  cacheWriteTokens: number
  knownCostUsd: number
  unknownCostCount: number
  costPerRequestUsd: number | null
  tokensPerRequest: number | null
  cacheHitRate: number | null
  cacheReportedRequestCount: number
  cacheAnomalyCount: number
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
  cacheAnomalies: BotMetricsCacheAnomalyRow[]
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
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  promptInputTokens: number
  totalTokens: number
  usageSource: BotMetricUsageSource
  cacheUsageStatus: BotCacheUsageStatus | null
  cacheHitRate: number | null
  cacheSavingsUsd: number | null
  cacheDiagnosis: BotCacheDiagnosis | null
  isCacheAnomaly: boolean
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
  directCacheHitRate: number | null
  directCacheReportedExchangeCount: number
  directCacheAnomalyCount: number
  directCacheSavingsUsd: number | null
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
    case 'team_card_watch':
      return 'Team card watch'
    case 'team_card_mention':
      return 'Team card mention'
    case 'team_card_reminder':
      return 'Team card reminder'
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
    case 'team_card_watch':
      return 'Team card watch'
    case 'team_card_mention':
      return 'Team card mention'
    case 'team_card_reminder':
      return 'Team card reminder'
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

// ============================================================================
// Tool & Skill Usage Analytics (Issue #162)
// ============================================================================

export const BOT_METRICS_MAX_TOOL_NAME_CHARS = 160
export const BOT_METRICS_MAX_OFFERED_TOOLS_PER_TURN = 512
export const BOT_METRICS_MAX_SKILL_NAME_CHARS = 128
export const BOT_METRICS_MAX_SCRIPT_NAME_CHARS = 160

export const BOT_TOOL_CALL_STATUSES = ['ok', 'error', 'denied', 'blocked', 'aborted'] as const
export type BotToolCallStatus = (typeof BOT_TOOL_CALL_STATUSES)[number]

export const BOT_TOOL_METRIC_SOURCES = ['builtin', 'custom', 'mcp', 'unknown'] as const
export type BotToolMetricSource = (typeof BOT_TOOL_METRIC_SOURCES)[number]

export const BOT_TOOL_SERIES_GROUP_BY_OPTIONS = ['tool', 'category', 'bot', 'outcome'] as const
export type BotToolSeriesGroupBy = (typeof BOT_TOOL_SERIES_GROUP_BY_OPTIONS)[number]

export const BOT_SKILL_METRIC_SOURCES = ['local', 'library', 'external', 'unknown'] as const
export type BotSkillMetricSource = (typeof BOT_SKILL_METRIC_SOURCES)[number]

export type BotSkillInclusionOrigin = 'local' | 'explicit' | 'inherited'

export const BOT_SKILL_USAGE_ACTIONS = [
  'list_skills',
  'get_skill',
  'run_skill_script',
  'add_skill',
  'remove_skill',
] as const
export type BotSkillUsageAction = (typeof BOT_SKILL_USAGE_ACTIONS)[number]

export const BOT_SKILL_USAGE_OUTCOMES = [
  'found',
  'not_found',
  'ok',
  'error',
  'timedOut',
  'blocked',
  'denied',
  'aborted',
] as const
export type BotSkillUsageOutcome = (typeof BOT_SKILL_USAGE_OUTCOMES)[number]

export const BOT_SKILL_SERIES_GROUP_BY_OPTIONS = ['skill', 'bot', 'outcome'] as const
export type BotSkillSeriesGroupBy = (typeof BOT_SKILL_SERIES_GROUP_BY_OPTIONS)[number]

export const BOT_DASHBOARD_TABS = ['overview', 'tools', 'skills'] as const
export type BotDashboardTab = (typeof BOT_DASHBOARD_TABS)[number]

const VALID_TOOL_STATUS_SET: ReadonlySet<string> = new Set(BOT_TOOL_CALL_STATUSES)
const VALID_TOOL_SOURCE_SET: ReadonlySet<string> = new Set(BOT_TOOL_METRIC_SOURCES)
const VALID_SKILL_ACTION_SET: ReadonlySet<string> = new Set(BOT_SKILL_USAGE_ACTIONS)
const VALID_SKILL_OUTCOME_SET: ReadonlySet<string> = new Set(BOT_SKILL_USAGE_OUTCOMES)
const VALID_SKILL_SOURCE_SET: ReadonlySet<string> = new Set(BOT_SKILL_METRIC_SOURCES)

export function isBotSkillMetricSource(value: unknown): value is BotSkillMetricSource {
  return typeof value === 'string' && VALID_SKILL_SOURCE_SET.has(value)
}

export function isBotToolCallStatus(value: unknown): value is BotToolCallStatus {
  return typeof value === 'string' && VALID_TOOL_STATUS_SET.has(value)
}

export function isBotToolMetricSource(value: unknown): value is BotToolMetricSource {
  return typeof value === 'string' && VALID_TOOL_SOURCE_SET.has(value)
}

export function isBotSkillUsageAction(value: unknown): value is BotSkillUsageAction {
  return typeof value === 'string' && VALID_SKILL_ACTION_SET.has(value)
}

export function isBotSkillUsageOutcome(value: unknown): value is BotSkillUsageOutcome {
  return typeof value === 'string' && VALID_SKILL_OUTCOME_SET.has(value)
}

/** Normalize a tool name for metrics storage (trimmed, control-char-free, bounded). */
export function normalizeMetricToolName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim()
  if (!cleaned) return null
  return cleaned.length > BOT_METRICS_MAX_TOOL_NAME_CHARS
    ? cleaned.slice(0, BOT_METRICS_MAX_TOOL_NAME_CHARS)
    : cleaned
}

/** Normalize, deduplicate, sort, and bound a list of offered tool names (no descriptions/schemas). */
export function normalizeOfferedToolNames(
  names: readonly unknown[] | null | undefined,
  maxCount: number = BOT_METRICS_MAX_OFFERED_TOOLS_PER_TURN,
): string[] {
  if (!Array.isArray(names) || names.length === 0) return []
  const seen = new Set<string>()
  for (const raw of names) {
    const normalized = normalizeMetricToolName(raw)
    if (normalized) seen.add(normalized)
  }
  const sorted = [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const cap = Math.max(1, Math.floor(maxCount))
  return sorted.length > cap ? sorted.slice(0, cap) : sorted
}

/**
 * Extract only tool names from a provider request payload (`payload.tools`)
 * without ever reading or copying tool descriptions, schemas, or prompts.
 */
export function extractOfferedToolNamesFromPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return []
  const rec = payload as Record<string, unknown>
  const tools = rec.tools
  if (!Array.isArray(tools) || tools.length === 0) return []
  const names: string[] = []
  for (const item of tools) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    if (typeof entry.name === 'string') {
      names.push(entry.name)
      continue
    }
    if (entry.function && typeof entry.function === 'object' && !Array.isArray(entry.function)) {
      const fn = entry.function as Record<string, unknown>
      if (typeof fn.name === 'string') {
        names.push(fn.name)
      }
    }
  }
  return normalizeOfferedToolNames(names)
}

/**
 * Classify a tool call error/block/denial into a strictly allowlisted bounded
 * category token (never stores raw error payloads or sensitive arguments).
 */
export function classifyToolErrorCategory(
  status: BotToolCallStatus,
  errorText?: string | null,
  details?: unknown,
): string | null {
  if (status === 'ok') return null
  if (status === 'denied') return 'user_denied'
  if (status === 'aborted') return 'aborted'

  const lower = typeof errorText === 'string' ? errorText.toLowerCase() : ''

  if (status === 'blocked') {
    if (lower.includes('read-only') || lower.includes('readonly')) return 'read_only'
    if (lower.includes('mcp') && (lower.includes('not enabled') || lower.includes('assigned'))) return 'mcp_unassigned'
    if (lower.includes('depth') || lower.includes('budget') || lower.includes('cycle') || lower.includes('self')) {
      return 'communication_limit'
    }
    if (lower.includes('not registered')) return 'unregistered_tool'
    if (lower.includes('descendant') || lower.includes('permission') || lower.includes('not allowed')) {
      return 'permission_denied'
    }
    return 'policy_blocked'
  }

  const det =
    details && typeof details === 'object' && !Array.isArray(details)
      ? (details as Record<string, unknown>)
      : null
  if (det) {
    if (det.timedOut === true) return 'timeout'
    if (det.cancelled === true || det.aborted === true) return 'aborted'
    if (det.runtimeUnavailable === true) return 'runtime_unavailable'
    if (det.concurrencyLimited === true) return 'concurrency_limit'
    if (det.ambiguous === true) return 'ambiguous'
    if (det.found === false) return 'not_found'
  }

  if (lower.includes('timed out') || lower.includes('timeout')) return 'timeout'
  if (lower.includes('not found') || lower.includes('enoent') || lower.includes('does not exist')) return 'not_found'
  if (lower.includes('ambiguous')) return 'ambiguous'
  if (lower.includes('permission') || lower.includes('eacces') || lower.includes('eperm') || lower.includes('forbidden') || lower.includes('unauthorized')) {
    return 'permission'
  }
  if (lower.includes('invalid') || lower.includes('provide ') || lower.includes('required') || /\bexpected\b/.test(lower)) {
    return 'validation'
  }
  if (lower.includes('econnrefused') || lower.includes('fetch failed') || lower.includes('network')) {
    return 'network'
  }
  if (lower.includes('abort') || lower.includes('cancel')) return 'aborted'
  return 'execution_error'
}

/** Sanitize a skill slug/name snapshot for metrics (bounded, single-line, control-char-free). */
export function sanitizeSkillMetricName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return null
  return cleaned.length > BOT_METRICS_MAX_SKILL_NAME_CHARS
    ? cleaned.slice(0, BOT_METRICS_MAX_SKILL_NAME_CHARS)
    : cleaned
}

/** Sanitize a skill script filename/attachment identifier for metrics (basename only, bounded). */
export function sanitizeSkillScriptFilename(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.replace(CONTROL_CHARS_RE, '').trim()
  if (!trimmed) return null
  const base = trimmed.split(/[\\/]/).pop()?.trim() ?? trimmed
  if (!base) return null
  return base.length > BOT_METRICS_MAX_SCRIPT_NAME_CHARS
    ? base.slice(0, BOT_METRICS_MAX_SCRIPT_NAME_CHARS)
    : base
}

function parsePositiveSkillInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim())
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
  }
  return null
}

/**
 * Allowlisted in-memory metadata extracted from a skill tool invocation's arguments.
 * Strictly omits search queries, skill descriptions, skill instructions, and script argv.
 */
export interface ParsedSkillToolCallInput {
  action: BotSkillUsageAction
  /** For `list_skills`: whether a non-empty `query` filter was passed (query text is never stored). */
  queryFiltered?: boolean
  /** Requested numeric skill id when parseable (for `get_skill`, `run_skill_script`, `remove_skill`). */
  requestedSkillId?: number | null
  /** Requested bounded skill slug/name when parseable. */
  requestedSkillName?: string | null
  /** Requested prefixed skill source when caller passed `library:<id>` or `external:<id>`. */
  requestedSkillSource?: BotSkillMetricSource | null
  /** Requested library/external ref id when parseable. */
  requestedSkillRefId?: string | null
  /** Requested bounded script filename/id (for `run_skill_script` only; never argv/content). */
  requestedScriptName?: string | null
}

function parsePrefixedSkillTarget(raw: unknown): {
  source: BotSkillMetricSource | null
  refId: string | null
  numericId: number | null
  name: string | null
} {
  if (typeof raw === 'number') {
    return { source: null, refId: null, numericId: parsePositiveSkillInt(raw), name: null }
  }
  if (typeof raw !== 'string') {
    return { source: null, refId: null, numericId: null, name: null }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { source: null, refId: null, numericId: null, name: null }
  if (trimmed.startsWith('library:')) {
    const ref = sanitizeShortMetricMeta(trimmed.slice('library:'.length), 64)
    return {
      source: 'library',
      refId: ref,
      numericId: parsePositiveSkillInt(ref),
      name: null,
    }
  }
  if (trimmed.startsWith('external:')) {
    const ref = sanitizeShortMetricMeta(trimmed.slice('external:'.length), 80)
    return {
      source: 'external',
      refId: ref,
      numericId: null,
      name: null,
    }
  }
  if (trimmed.startsWith('local:')) {
    const ref = sanitizeShortMetricMeta(trimmed.slice('local:'.length), 64)
    return {
      source: 'local',
      refId: ref,
      numericId: parsePositiveSkillInt(ref),
      name: null,
    }
  }
  if (/^\d+$/.test(trimmed)) {
    return { source: null, refId: null, numericId: parsePositiveSkillInt(trimmed), name: null }
  }
  return { source: null, refId: null, numericId: null, name: sanitizeSkillMetricName(trimmed) }
}

/**
 * Extract only allowlisted structural identifiers from a skill tool's arguments.
 * Never retains query strings, skill descriptions, skill instructions, or script arguments.
 */
export function parseSkillToolCallInput(toolName: string, args: unknown): ParsedSkillToolCallInput | null {
  if (!isBotSkillUsageAction(toolName)) return null
  const rec = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {}
  switch (toolName) {
    case 'list_skills': {
      const hasQuery = typeof rec.query === 'string' && rec.query.trim().length > 0
      return { action: 'list_skills', queryFiltered: hasQuery }
    }
    case 'get_skill':
    case 'remove_skill': {
      const fromId = parsePrefixedSkillTarget(rec.id)
      const fromName = parsePrefixedSkillTarget(rec.name)
      const requestedSkillId = fromId.numericId ?? fromName.numericId
      const requestedSkillName = fromName.name ?? fromId.name
      const requestedSkillSource = fromId.source ?? fromName.source
      const requestedSkillRefId = fromId.refId ?? fromName.refId
      return {
        action: toolName,
        requestedSkillId,
        requestedSkillName,
        ...(requestedSkillSource ? { requestedSkillSource } : {}),
        ...(requestedSkillRefId ? { requestedSkillRefId } : {}),
      }
    }
    case 'add_skill': {
      const requestedSkillName = sanitizeSkillMetricName(rec.name)
      return {
        action: 'add_skill',
        requestedSkillName,
      }
    }
    case 'run_skill_script': {
      const parsedSkill = parsePrefixedSkillTarget(rec.skill)
      const requestedScriptName = sanitizeSkillScriptFilename(rec.script)
      return {
        action: 'run_skill_script',
        requestedSkillId: parsedSkill.numericId,
        requestedSkillName: parsedSkill.name,
        ...(parsedSkill.source ? { requestedSkillSource: parsedSkill.source } : {}),
        ...(parsedSkill.refId ? { requestedSkillRefId: parsedSkill.refId } : {}),
        requestedScriptName,
      }
    }
  }
}

export interface ExtractedSkillUsageMetrics {
  action: BotSkillUsageAction
  skillSource: BotSkillMetricSource
  skillRefId: string | null
  sourceId: string | null
  sourceLabel: string | null
  relativePath: string | null
  inclusionOrigin: BotSkillInclusionOrigin | null
  skillId: number | null
  skillName: string | null
  targetKey: string
  resolved: boolean
  queryFiltered: boolean | null
  scriptName: string | null
  scriptRuntime: string | null
  outcome: BotSkillUsageOutcome
  durationMs: number
}

const VALID_SCRIPT_RUNTIMES: ReadonlySet<string> = new Set([
  'bash',
  'powershell',
  'python',
  'node',
  'shebang',
  'binary',
])

function resolveSkillSourceFromDetails(det: Record<string, unknown> | null, fallback: BotSkillMetricSource = 'local'): BotSkillMetricSource {
  const raw = det?.skillSource ?? det?.source
  if (isBotSkillMetricSource(raw)) return raw
  const skillObj =
    det?.skill && typeof det.skill === 'object' && !Array.isArray(det.skill)
      ? (det.skill as Record<string, unknown>)
      : null
  if (isBotSkillMetricSource(skillObj?.source)) return skillObj.source
  return fallback
}

function sanitizeShortMetricMeta(raw: unknown, maxLen = 120): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim()
  if (!cleaned) return null
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned
}

function buildUnresolvedSkillTargetKey(parsed: ParsedSkillToolCallInput | null): {
  skillSource: BotSkillMetricSource
  skillRefId: string | null
  skillId: number | null
  skillName: string | null
  targetKey: string
} {
  const reqSource = parsed?.requestedSkillSource ?? 'unknown'
  const reqRef = parsed?.requestedSkillRefId ?? null
  const reqId = parsed?.requestedSkillId ?? null
  const reqName = parsed?.requestedSkillName ?? null
  if (reqSource === 'library' && reqRef) {
    return {
      skillSource: 'library',
      skillRefId: reqRef,
      skillId: null,
      skillName: reqName ?? `library:${reqRef}`,
      targetKey: `miss:library:${reqRef}`,
    }
  }
  if (reqSource === 'external' && reqRef) {
    return {
      skillSource: 'external',
      skillRefId: reqRef,
      skillId: null,
      skillName: reqName ?? `external:${reqRef}`,
      targetKey: `miss:external:${reqRef}`,
    }
  }
  const normalizedReqKey = reqName ? reqName.toLowerCase() : null
  return {
    skillSource: reqSource === 'local' ? 'local' : 'unknown',
    skillRefId: reqRef,
    skillId: reqId,
    skillName: reqName ?? (reqId !== null ? `#${reqId}` : null),
    targetKey: normalizedReqKey
      ? `miss:name:${normalizedReqKey}`
      : reqId !== null
        ? `miss:id:${reqId}`
        : 'unknown',
  }
}

function parseInclusionOrigin(raw: unknown): BotSkillInclusionOrigin | null {
  return raw === 'local' || raw === 'explicit' || raw === 'inherited' ? raw : null
}

/**
 * Derive privacy-safe, allowlisted skill usage metrics from a completed skill tool call.
 */
export function extractSkillUsageMetrics(input: {
  toolName: string
  toolStatus: BotToolCallStatus
  parsedInput?: ParsedSkillToolCallInput | null
  resultDetails?: unknown
  durationMs: number
}): ExtractedSkillUsageMetrics | null {
  if (!isBotSkillUsageAction(input.toolName)) return null
  const action = input.toolName
  const parsed = input.parsedInput ?? null
  const det =
    input.resultDetails && typeof input.resultDetails === 'object' && !Array.isArray(input.resultDetails)
      ? (input.resultDetails as Record<string, unknown>)
      : null
  const durationMs = Math.max(0, Math.round(Number.isFinite(input.durationMs) ? input.durationMs : 0))

  if (action === 'list_skills') {
    const outcome: BotSkillUsageOutcome =
      input.toolStatus === 'ok'
        ? 'ok'
        : input.toolStatus === 'blocked' || input.toolStatus === 'denied' || input.toolStatus === 'aborted'
          ? input.toolStatus
          : 'error'
    return {
      action,
      skillSource: 'unknown',
      skillRefId: null,
      sourceId: null,
      sourceLabel: null,
      relativePath: null,
      inclusionOrigin: null,
      skillId: null,
      skillName: null,
      targetKey: 'catalog',
      resolved: false,
      queryFiltered: parsed?.queryFiltered ?? false,
      scriptName: null,
      scriptRuntime: null,
      outcome,
      durationMs,
    }
  }

  if (action === 'get_skill') {
    const skillObj =
      det?.skill && typeof det.skill === 'object' && !Array.isArray(det.skill)
        ? (det.skill as Record<string, unknown>)
        : null
    const source = resolveSkillSourceFromDetails(det, 'local')
    const inclusionOrigin = parseInclusionOrigin(det?.inclusionOrigin ?? skillObj?.inclusionOrigin)
    const sourceId = sanitizeShortMetricMeta(det?.sourceId ?? skillObj?.sourceId, 80)
    const sourceLabel = sanitizeShortMetricMeta(det?.sourceLabel ?? skillObj?.sourceLabel, 120)
    const relativePath = sanitizeShortMetricMeta(det?.relativePath ?? skillObj?.relativePath, 160)
    const resolvedName = sanitizeSkillMetricName(skillObj?.name ?? det?.skillName)

    if (input.toolStatus === 'ok' && det?.found === true) {
      if (source === 'library') {
        const refId = sanitizeShortMetricMeta(
          det?.skillRefId ?? (skillObj?.id !== undefined ? String(skillObj.id) : null),
          64,
        )
        if (refId) {
          return {
            action,
            skillSource: 'library',
            skillRefId: refId,
            sourceId: null,
            sourceLabel: 'Skill Library',
            relativePath: null,
            inclusionOrigin: inclusionOrigin ?? 'explicit',
            skillId: null,
            skillName: resolvedName ?? `library:${refId}`,
            targetKey: `library:${refId}`,
            resolved: true,
            queryFiltered: null,
            scriptName: null,
            scriptRuntime: null,
            outcome: 'found',
            durationMs,
          }
        }
      } else if (source === 'external') {
        const refId = sanitizeShortMetricMeta(
          det?.skillRefId ?? (typeof skillObj?.id === 'string' ? skillObj.id : null),
          80,
        )
        if (refId) {
          return {
            action,
            skillSource: 'external',
            skillRefId: refId,
            sourceId,
            sourceLabel,
            relativePath,
            inclusionOrigin: inclusionOrigin ?? 'explicit',
            skillId: null,
            skillName: resolvedName ?? relativePath ?? refId,
            targetKey: `external:${refId}`,
            resolved: true,
            queryFiltered: null,
            scriptName: null,
            scriptRuntime: null,
            outcome: 'found',
            durationMs,
          }
        }
      } else {
        const resolvedId = parsePositiveSkillInt(skillObj?.id)
        if (resolvedId !== null) {
          return {
            action,
            skillSource: 'local',
            skillRefId: null,
            sourceId: null,
            sourceLabel: null,
            relativePath: null,
            inclusionOrigin: 'local',
            skillId: resolvedId,
            skillName: resolvedName ?? `skill-${resolvedId}`,
            targetKey: `id:${resolvedId}`,
            resolved: true,
            queryFiltered: null,
            scriptName: null,
            scriptRuntime: null,
            outcome: 'found',
            durationMs,
          }
        }
      }
    }

    const unresolved = buildUnresolvedSkillTargetKey(parsed)
    const detSource = resolveSkillSourceFromDetails(det, unresolved.skillSource)
    const detRefId = sanitizeShortMetricMeta(det?.skillRefId, 80) ?? unresolved.skillRefId

    if (input.toolStatus === 'blocked' || input.toolStatus === 'denied' || input.toolStatus === 'aborted') {
      return {
        action,
        skillSource: detSource,
        skillRefId: detRefId,
        sourceId,
        sourceLabel,
        relativePath,
        inclusionOrigin,
        skillId: unresolved.skillId,
        skillName: unresolved.skillName,
        targetKey: unresolved.targetKey,
        resolved: false,
        queryFiltered: null,
        scriptName: null,
        scriptRuntime: null,
        outcome: input.toolStatus,
        durationMs,
      }
    }

    const hasRequested = unresolved.skillName !== null || unresolved.skillId !== null || detRefId !== null
    const isNotFound = det?.found === false && det?.ambiguous !== true && hasRequested
    const outcome: BotSkillUsageOutcome = isNotFound ? 'not_found' : 'error'
    const targetKey = hasRequested ? unresolved.targetKey : 'invalid'
    return {
      action,
      skillSource: detSource,
      skillRefId: detRefId,
      sourceId,
      sourceLabel,
      relativePath,
      inclusionOrigin,
      skillId: unresolved.skillId,
      skillName: unresolved.skillName,
      targetKey,
      resolved: false,
      queryFiltered: null,
      scriptName: null,
      scriptRuntime: null,
      outcome,
      durationMs,
    }
  }

  if (action === 'run_skill_script') {
    const detSource = resolveSkillSourceFromDetails(det, parsed?.requestedSkillSource ?? 'local')
    const sourceId = sanitizeShortMetricMeta(det?.sourceId, 80)
    const sourceLabel = sanitizeShortMetricMeta(det?.sourceLabel, 120)
    const relativePath = sanitizeShortMetricMeta(det?.relativePath, 160)
    const inclusionOrigin = parseInclusionOrigin(det?.inclusionOrigin)
    const resolvedName = sanitizeSkillMetricName(det?.skillName)
    const scriptName = sanitizeSkillScriptFilename(det?.scriptName) ?? parsed?.requestedScriptName ?? null
    const scriptRuntime =
      typeof det?.runtime === 'string' && VALID_SCRIPT_RUNTIMES.has(det.runtime) ? det.runtime : null
    const detailDuration =
      typeof det?.durationMs === 'number' && Number.isFinite(det.durationMs) && det.durationMs > 0
        ? Math.round(det.durationMs)
        : durationMs

    let outcome: BotSkillUsageOutcome
    if (input.toolStatus === 'blocked') {
      outcome = 'blocked'
    } else if (input.toolStatus === 'denied') {
      outcome = 'denied'
    } else if (det?.timedOut === true) {
      outcome = 'timedOut'
    } else if (input.toolStatus === 'aborted' || det?.cancelled === true) {
      outcome = 'aborted'
    } else if (det?.concurrencyLimited === true) {
      outcome = 'blocked'
    } else if (det?.found === false) {
      outcome = 'not_found'
    } else if (input.toolStatus === 'ok' && det?.ok !== false) {
      outcome = 'ok'
    } else {
      outcome = 'error'
    }

    if (det?.found !== false && detSource === 'library' && det?.skillRefId) {
      const refId = sanitizeShortMetricMeta(String(det.skillRefId), 64)
      if (refId) {
        return {
          action,
          skillSource: 'library',
          skillRefId: refId,
          sourceId: null,
          sourceLabel: 'Skill Library',
          relativePath: null,
          inclusionOrigin: inclusionOrigin ?? 'explicit',
          skillId: null,
          skillName: resolvedName ?? `library:${refId}`,
          targetKey: `library:${refId}`,
          resolved: true,
          queryFiltered: null,
          scriptName,
          scriptRuntime,
          outcome,
          durationMs: detailDuration,
        }
      }
    }
    if (det?.found !== false && detSource === 'external' && det?.skillRefId) {
      const refId = sanitizeShortMetricMeta(String(det.skillRefId), 80)
      if (refId) {
        return {
          action,
          skillSource: 'external',
          skillRefId: refId,
          sourceId,
          sourceLabel,
          relativePath,
          inclusionOrigin: inclusionOrigin ?? 'explicit',
          skillId: null,
          skillName: resolvedName ?? relativePath ?? refId,
          targetKey: `external:${refId}`,
          resolved: true,
          queryFiltered: null,
          scriptName,
          scriptRuntime,
          outcome,
          durationMs: detailDuration,
        }
      }
    }

    const resolvedId = parsePositiveSkillInt(det?.skillId)
    if (resolvedId !== null) {
      return {
        action,
        skillSource: 'local',
        skillRefId: null,
        sourceId: null,
        sourceLabel: null,
        relativePath: null,
        inclusionOrigin: 'local',
        skillId: resolvedId,
        skillName: resolvedName ?? `skill-${resolvedId}`,
        targetKey: `id:${resolvedId}`,
        resolved: true,
        queryFiltered: null,
        scriptName,
        scriptRuntime,
        outcome,
        durationMs: detailDuration,
      }
    }

    const unresolved = buildUnresolvedSkillTargetKey(parsed)
    return {
      action,
      skillSource: unresolved.skillSource,
      skillRefId: unresolved.skillRefId,
      sourceId,
      sourceLabel,
      relativePath,
      inclusionOrigin,
      skillId: unresolved.skillId,
      skillName: resolvedName ?? unresolved.skillName,
      targetKey: unresolved.targetKey,
      resolved: false,
      queryFiltered: null,
      scriptName,
      scriptRuntime,
      outcome,
      durationMs: detailDuration,
    }
  }

  // `add_skill` / `remove_skill`
  const skillObj =
    det?.skill && typeof det.skill === 'object' && !Array.isArray(det.skill)
      ? (det.skill as Record<string, unknown>)
      : null
  const resolvedId = parsePositiveSkillInt(skillObj?.id)
  const resolvedName = sanitizeSkillMetricName(skillObj?.name)
  const reqId = parsed?.requestedSkillId ?? null
  const reqName = parsed?.requestedSkillName ?? null
  const reqSource = parsed?.requestedSkillSource ?? null
  const reqRefId = parsed?.requestedSkillRefId ? sanitizeShortMetricMeta(parsed.requestedSkillRefId, 80) : null
  const detSourceForMgmt = resolveSkillSourceFromDetails(det, reqSource ?? 'local')
  const detRefId =
    det?.skillRefId !== undefined && det?.skillRefId !== null
      ? sanitizeShortMetricMeta(String(det.skillRefId), 80)
      : reqRefId
  const isNonLocalTarget = resolvedId === null && (detSourceForMgmt === 'library' || detSourceForMgmt === 'external')

  const skillId = isNonLocalTarget ? null : (resolvedId ?? reqId)
  const skillRefId = isNonLocalTarget ? detRefId : null
  const skillName =
    resolvedName ??
    reqName ??
    (isNonLocalTarget && skillRefId
      ? `${detSourceForMgmt}:${skillRefId}`
      : skillId !== null
        ? `#${skillId}`
        : null)
  const resolved = resolvedId !== null
  const targetKey = resolved
    ? `id:${resolvedId}`
    : isNonLocalTarget && skillRefId
      ? `${detSourceForMgmt}:${skillRefId}`
      : isNonLocalTarget && skillName
        ? `${detSourceForMgmt}:name:${skillName.toLowerCase()}`
        : skillName
          ? `name:${skillName.toLowerCase()}`
          : skillId !== null
            ? `id:${skillId}`
            : 'unknown'
  const outcome: BotSkillUsageOutcome =
    input.toolStatus === 'ok'
      ? 'ok'
      : input.toolStatus === 'blocked' || input.toolStatus === 'denied' || input.toolStatus === 'aborted'
        ? input.toolStatus
        : action === 'remove_skill' &&
            det?.removed === false &&
            det?.ambiguous !== true &&
            det?.error !== 'library-skill-readonly' &&
            (reqName !== null || reqId !== null)
          ? 'not_found'
          : 'error'

  return {
    action,
    skillSource: detSourceForMgmt,
    skillRefId,
    sourceId: null,
    sourceLabel: detSourceForMgmt === 'library' ? 'Skill Library' : null,
    relativePath: null,
    inclusionOrigin: isNonLocalTarget ? null : 'local',
    skillId,
    skillName,
    targetKey,
    resolved,
    queryFiltered: null,
    scriptName: null,
    scriptRuntime: null,
    outcome,
    durationMs,
  }
}

export function formatMetricToolDisplayName(toolName: string): { displayName: string; mcpServer: string | null } {
  if (isMcpToolName(toolName)) {
    const parsed = parseMcpToolName(toolName)
    const mcpServer = parsed ? parsed.serverNamespace.replace(/^mcp__/, '') : 'mcp'
    return {
      displayName: formatMcpToolLabel(toolName),
      mcpServer,
    }
  }
  return { displayName: toolName, mcpServer: null }
}

export function formatToolStatusLabel(status: BotToolCallStatus | string): string {
  switch (status) {
    case 'ok':
      return 'OK'
    case 'error':
      return 'Error'
    case 'denied':
      return 'Denied'
    case 'blocked':
      return 'Blocked'
    case 'aborted':
      return 'Aborted'
    default:
      return status
  }
}

export function formatToolCategoryLabel(category: string): string {
  switch (category) {
    case 'sandbox':
      return 'Sandbox'
    case 'retrieval':
      return 'Retrieval'
    case 'communication':
      return 'Communication'
    case 'routines':
      return 'Routines'
    case 'jobs':
      return 'Jobs'
    case 'opengit-read':
      return 'OpenGit Read'
    case 'opengit-action':
      return 'OpenGit Action'
    case 'agent-management':
      return 'Agent Mgmt'
    case 'cli-agents':
      return 'CLI Agents'
    case 'mcp':
      return 'MCP'
    case 'admin':
      return 'Admin'
    case 'unknown':
      return 'Other'
    default:
      return category.replace(/[_-]+/g, ' ')
  }
}

export function formatSkillOutcomeLabel(outcome: BotSkillUsageOutcome | string): string {
  switch (outcome) {
    case 'found':
      return 'Found'
    case 'not_found':
      return 'Not found'
    case 'ok':
      return 'OK'
    case 'error':
      return 'Error'
    case 'timedOut':
      return 'Timed out'
    case 'blocked':
      return 'Blocked'
    case 'denied':
      return 'Denied'
    case 'aborted':
      return 'Aborted'
    default:
      return outcome
  }
}

// ============================================================================
// Tools & Skills Dashboard Query & Response DTOs
// ============================================================================

export interface BotToolsMetricsQuery extends BotMetricsFilter {
  bucket?: BotMetricsTimeBucket
  groupBy?: BotToolSeriesGroupBy
  /** Optional category filter (e.g. `'sandbox'`, `'retrieval'`, `'mcp'`). */
  category?: string | null
  /** Optional exact tool name filter. */
  toolName?: string | null
  compare?: { mode: 'previous' } | { mode: 'custom'; from: number; to: number } | null
}

export interface BotToolsMetricsKpiSummary {
  totalCalls: number
  distinctToolsUsed: number
  distinctToolsOffered: number
  turnCount: number
  callsPerTurn: number | null
  okCount: number
  errorCount: number
  deniedCount: number
  blockedCount: number
  abortedCount: number
  errorRate: number | null
  deniedRate: number | null
  errorDeniedRate: number | null
  avgDurationMs: number | null
  p95DurationMs: number | null
  /** Tools offered in the selected range/bot selection with 0 calls since recording began. */
  offeredNeverCalledCount: number
  /** Tools offered in the selected range/bot selection with 0 calls in the selected range. */
  offeredNotCalledInRangeCount: number
  /** Known/previously-seen tools with 0 offered turns in the selected range/bot selection. */
  notOfferedCount: number
  /** Tools with 0 calls across all recorded metrics history. */
  allTimeNeverCalledCount: number
  usedRollups: boolean
}

export interface BotToolsMetricsComparison {
  from: number
  to: number
  kpis: BotToolsMetricsKpiSummary
  deltas: {
    totalCalls: BotMetricsDelta
    distinctToolsUsed: BotMetricsDelta
    callsPerTurn: BotMetricsDelta
    errorDeniedRate: BotMetricsDelta
    avgDurationMs: BotMetricsDelta
    p95DurationMs: BotMetricsDelta
    offeredNeverCalledCount: BotMetricsDelta
  }
}

export interface BotToolsTimeSeriesSegment {
  key: string
  label: string
  callCount: number
  okCount: number
  errorCount: number
  deniedCount: number
  blockedCount: number
  abortedCount: number
}

export interface BotToolsTimeSeriesBucket {
  bucketStart: number
  callCount: number
  okCount: number
  errorCount: number
  deniedCount: number
  blockedCount: number
  abortedCount: number
  segments: BotToolsTimeSeriesSegment[]
}

export interface BotToolsMetricsToolRow {
  toolName: string
  displayName: string
  mcpServer: string | null
  category: string
  source: BotToolMetricSource
  mutating: boolean | null
  calls: number
  okCount: number
  errorCount: number
  deniedCount: number
  blockedCount: number
  abortedCount: number
  errorRate: number | null
  errorDeniedRate: number | null
  avgDurationMs: number | null
  p95DurationMs: number | null
  uniqueBots: number
  offeredTurns: number
  lastCalledAt: number | null
  allTimeCalls: number
  allTimeLastCalledAt: number | null
  /** Offered in the selected range/bot selection and never called since recording began. */
  offeredNeverCalled: boolean
  /** Offered in the selected range/bot selection with 0 calls in the selected range. */
  notCalledInRange: boolean
  /** Zero calls across all recorded history (raw + rollups). */
  neverCalledAllTime: boolean
  /** Zero offered turns and zero calls in the selected range (unavailable/unconfigured/unassigned). */
  notOfferedInRange: boolean
  /** Optional retained exchange ID for drill-down into AI Request Inspector (no raw payloads stored). */
  latestRetainedExchangeId: string | null
  /** Optional bot ID associated with the most recent call for Activity log drill-down. */
  latestBotId: string | null
}

export interface BotToolsUnusedSummary {
  /** Tools offered in the selected range with zero calls in the selected range. */
  offeredNotCalledInRange: BotToolsMetricsToolRow[]
  /** Subset of offered tools with zero calls since metrics recording began. */
  offeredNeverCalledAllTime: BotToolsMetricsToolRow[]
  /** Known or previously-seen tools NOT offered in the selected range/bot selection. */
  notOfferedInRange: BotToolsMetricsToolRow[]
  /** All known/offered tools with zero calls since metrics recording began. */
  neverCalledAllTime: BotToolsMetricsToolRow[]
}

export interface BotToolsMetricsDashboardData {
  degraded: boolean
  degradedMessage?: string | null
  recordingEnabled: boolean
  resolvedBucket: BotMetricsResolvedTimeBucket
  groupBy: BotToolSeriesGroupBy
  kpis: BotToolsMetricsKpiSummary
  comparison: BotToolsMetricsComparison | null
  timeSeries: BotToolsTimeSeriesBucket[]
  tools: BotToolsMetricsToolRow[]
  unused: BotToolsUnusedSummary
  categories: string[]
  filterOptions: BotMetricsFilterOptions
  generatedAt: number
}

export interface BotSkillsMetricsQuery extends BotMetricsFilter {
  bucket?: BotMetricsTimeBucket
  groupBy?: BotSkillSeriesGroupBy
  compare?: { mode: 'previous' } | { mode: 'custom'; from: number; to: number } | null
}

export interface BotSkillsMetricsKpiSummary {
  /** Total `get_skill` lookup attempts in range. */
  totalLookups: number
  lookupHitCount: number
  lookupMissCount: number
  lookupErrorCount: number
  lookupHitRate: number | null
  listSkillsCalls: number
  listSkillsFilteredCalls: number
  listSkillsRecentCalls: number
  /** Distinct saved skills successfully looked up in range. */
  uniqueSkillsLookedUp: number
  scriptRuns: number
  scriptOkCount: number
  scriptErrorCount: number
  scriptTimedOutCount: number
  scriptBlockedCount: number
  scriptAbortedCount: number
  skillManagementCalls: number
  addSkillCalls: number
  removeSkillCalls: number
  savedSkillCount: number
  /** Existing saved skills with zero lookups since recording began. */
  savedSkillsNeverLookedUpCount: number
  /** Existing saved skills with zero lookups in the selected range (but possibly looked up before). */
  savedSkillsNotLookedUpInRangeCount: number
  /** Distinct unresolved (`not_found`) lookup targets in range. */
  unresolvedTargetCount: number
  usedRollups: boolean
}

export interface BotSkillsMetricsComparison {
  from: number
  to: number
  kpis: BotSkillsMetricsKpiSummary
  deltas: {
    totalLookups: BotMetricsDelta
    listSkillsCalls: BotMetricsDelta
    uniqueSkillsLookedUp: BotMetricsDelta
    scriptRuns: BotMetricsDelta
    lookupHitCount: BotMetricsDelta
    lookupMissCount: BotMetricsDelta
  }
}

export interface BotSkillsTimeSeriesSegment {
  key: string
  label: string
  lookupCount: number
  scriptRunCount: number
  totalCount: number
}

export interface BotSkillsTimeSeriesBucket {
  bucketStart: number
  lookupCount: number
  lookupHitCount: number
  lookupMissCount: number
  listSkillsCount: number
  scriptRunCount: number
  totalCount: number
  segments: BotSkillsTimeSeriesSegment[]
}

export interface BotSkillsScriptBreakdownRow {
  scriptName: string
  runs: number
  okCount: number
  errorCount: number
  timedOutCount: number
  blockedCount: number
  abortedCount: number
  avgDurationMs: number | null
}

export interface BotSkillsMetricsSkillRow {
  targetKey: string
  skillSource: BotSkillMetricSource
  skillRefId: string | null
  sourceLabel: string | null
  relativePath: string | null
  skillId: number | null
  skillName: string
  botId: string | null
  botName: string | null
  /** True when the skill no longer exists in its backing table (historical snapshot). */
  deleted: boolean
  /** True when an external skill folder is currently missing on disk. */
  missing?: boolean
  lookups: number
  uniqueBots: number
  lastLookedUpAt: number | null
  allTimeLookups: number
  allTimeLastLookedUpAt: number | null
  scriptRuns: number
  scriptOkCount: number
  scriptErrorCount: number
  scriptTimedOutCount: number
  scriptBlockedCount: number
  scriptAbortedCount: number
  avgScriptDurationMs: number | null
  lastScriptRunAt: number | null
  /** Zero lookups since metrics recording began. */
  neverLookedUp: boolean
  /** Zero lookups in the selected date range (whether or not looked up previously). */
  notLookedUpInPeriod: boolean
  scripts: BotSkillsScriptBreakdownRow[]
}

export interface BotSkillsUnresolvedTargetRow {
  targetKey: string
  skillSource?: BotSkillMetricSource
  targetLabel: string
  skillId: number | null
  skillName: string | null
  missCount: number
  uniqueBots: number
  lastMissedAt: number
}

export interface BotSkillsMetricsDashboardData {
  degraded: boolean
  degradedMessage?: string | null
  recordingEnabled: boolean
  resolvedBucket: BotMetricsResolvedTimeBucket
  groupBy: BotSkillSeriesGroupBy
  kpis: BotSkillsMetricsKpiSummary
  comparison: BotSkillsMetricsComparison | null
  timeSeries: BotSkillsTimeSeriesBucket[]
  skills: BotSkillsMetricsSkillRow[]
  unresolvedTargets: BotSkillsUnresolvedTargetRow[]
  filterOptions: BotMetricsFilterOptions
  generatedAt: number
}
