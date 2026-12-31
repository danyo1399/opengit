/**
 * Pure shared input-cache observability types, deterministic cache-miss
 * diagnosis classifier, anomaly detector, provider cache TTL heuristics,
 * and formatting helpers.
 *
 * Free of Node, Electron, and DOM APIs so it can be shared between the
 * main process, Desktop renderer, and unit tests.
 */
import type { BotAiExchangeSource, BotAiExchangeStatus } from './botAiExchanges'

export const BOT_CACHE_USAGE_STATUSES = ['reported', 'unavailable', 'estimated'] as const
export type BotCacheUsageStatus = (typeof BOT_CACHE_USAGE_STATUSES)[number]

export const BOT_CACHE_DIAGNOSES = [
  'cache_metrics_unavailable',
  'first_request',
  'warmup_expected',
  'model_or_provider_changed',
  'conversation_prefix_changed',
  'system_prompt_changed',
  'tools_changed',
  'idle_gap',
  'provider_cache_miss_with_stable_prefix',
] as const
export type BotCacheDiagnosis = (typeof BOT_CACHE_DIAGNOSES)[number]

export type BotCacheDiagnosisFactor =
  | BotCacheDiagnosis
  | 'cache_usage_estimated'
  | 'cache_usage_unavailable'
  | 'new_session'
  | 'session_changed'
  | 'after_compaction'
  | 'prefix_hash_mismatch'
  | 'sustained_degradation'

const VALID_CACHE_STATUS_SET: ReadonlySet<string> = new Set(BOT_CACHE_USAGE_STATUSES)
const VALID_CACHE_DIAGNOSIS_SET: ReadonlySet<string> = new Set(BOT_CACHE_DIAGNOSES)

export function isBotCacheUsageStatus(value: unknown): value is BotCacheUsageStatus {
  return typeof value === 'string' && VALID_CACHE_STATUS_SET.has(value)
}

export function isBotCacheDiagnosis(value: unknown): value is BotCacheDiagnosis {
  return typeof value === 'string' && VALID_CACHE_DIAGNOSIS_SET.has(value)
}

/**
 * Documented fixed thresholds for deterministic cache-miss diagnosis and
 * cache anomaly detection (v1 — no per-user settings or OS notifications).
 */
export const CACHE_DIAGNOSIS_THRESHOLDS = {
  /** Absolute hit-rate drop (0..1) from the prior comparable exchange considered a sharp drop. */
  sharpHitRateDropDelta: 0.35,
  /** Minimum prior comparable hit rate (0..1) required for a sharp drop anomaly (when cacheRead > 0). */
  minBaselineHitRateForSharpDrop: 0.4,
  /** Maximum current hit rate (0..1) to qualify as a sharp drop anomaly (when cacheRead > 0). */
  maxCurrentHitRateForSharpDrop: 0.25,
  /** Rolling baseline hit-rate drop (0..1) required for sustained degradation detection. */
  sustainedBaselineDropDelta: 0.35,
  /** Minimum rolling baseline hit rate (0..1) required for sustained degradation detection. */
  minSustainedBaselineHitRate: 0.5,
  /** Minimum prior comparable ok samples needed to evaluate sustained degradation. */
  minRecentBaselineSamples: 3,
  /** Default provider cache TTL heuristic (5 minutes). */
  defaultCacheTtlMs: 5 * 60 * 1_000,
} as const

/**
 * Sentinel SHA-256 hex digest representing an empty conversation prefix (`[]`).
 * Used by both `botCacheFingerprints` and `classifyCacheDiagnosis` so a reset
 * back to an empty prefix after a non-empty previous exchange is never confused
 * with prefix continuity.
 */
export const EMPTY_CONVERSATION_PREFIX_HASH =
  '2f5e983e9f639f3db0a34b98d8b7b405f92f6c53686f5f6d6c3d0c4d5b6e8a10'

const KNOWN_CACHE_REPORTING_PROVIDERS: ReadonlySet<string> = new Set([
  'anthropic',
  'openai',
  'openai-codex',
  'azure-openai',
  'google',
  'google-gemini-cli',
  'google-antigravity',
  'google-vertex',
  'amazon-bedrock',
  'xai',
  'deepseek',
  'openrouter',
  'kimi-coding',
  'minimax',
  'zai',
])

const KNOWN_CACHE_REPORTING_APIS: ReadonlySet<string> = new Set([
  'anthropic-messages',
  'openai-responses',
  'openai-codex-responses',
  'google-generative-ai',
  'google-gemini-cli',
  'google-vertex',
  'bedrock-converse-stream',
])

/** True when a provider/API is known to report prompt-cache usage metrics. */
export function isKnownCacheReportingProvider(
  provider: string | null | undefined,
  api?: string | null | undefined,
): boolean {
  const cleanProvider = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  if (cleanProvider && KNOWN_CACHE_REPORTING_PROVIDERS.has(cleanProvider)) return true
  const cleanApi = typeof api === 'string' ? api.trim().toLowerCase() : ''
  if (cleanApi && KNOWN_CACHE_REPORTING_APIS.has(cleanApi)) return true
  return false
}

export interface ProviderCacheTtlInfo {
  ttlMs: number
  caveat: string
}

/** Resolve heuristic provider/model cache TTL and user-facing caveat. */
export function resolveProviderCacheTtl(
  provider: string | null | undefined,
  _model?: string | null | undefined,
  api?: string | null | undefined,
): ProviderCacheTtlInfo {
  const p = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  const a = typeof api === 'string' ? api.trim().toLowerCase() : ''
  if (p === 'anthropic' || a === 'anthropic-messages' || p === 'amazon-bedrock' || a === 'bedrock-converse-stream') {
    return {
      ttlMs: 5 * 60 * 1_000,
      caveat: 'Anthropic prompt cache defaults to a 5-minute sliding TTL (1h if extended TTL is configured).',
    }
  }
  if (p === 'openai' || p === 'openai-codex' || p === 'azure-openai' || a === 'openai-responses' || a === 'openai-codex-responses') {
    return {
      ttlMs: 5 * 60 * 1_000,
      caveat: 'OpenAI automatic prompt caches typically stay warm for 5–10 minutes of inactivity (occasionally longer off-peak).',
    }
  }
  if (p === 'google' || p.startsWith('google-') || a.startsWith('google-')) {
    return {
      ttlMs: 5 * 60 * 1_000,
      caveat: 'Gemini implicit prompt caches typically expire after ~5 minutes of inactivity and vary by backend load.',
    }
  }
  return {
    ttlMs: CACHE_DIAGNOSIS_THRESHOLDS.defaultCacheTtlMs,
    caveat: 'Heuristic 5-minute cache TTL; actual provider cache lifetimes vary by provider and tier.',
  }
}

export interface CacheComparableSnapshot {
  exchangeId?: string
  sessionId?: string | null
  provider: string | null
  model: string | null
  api: string | null
  status?: BotAiExchangeStatus
  createdAt: number
  completedAt: number
  promptInputTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheUsageStatus: BotCacheUsageStatus
  cacheHitRate: number | null
  systemPromptHash: string | null
  toolsHash: string | null
  conversationPrefixHash: string | null
  conversationPostResponseHash: string | null
  isNewSession?: boolean
  afterCompaction?: boolean
  messageCount?: number
}

export interface CacheBaselineSummary {
  sampleCount: number
  avgHitRate: number | null
  previousWasDegraded?: boolean
}

export interface CacheHashComparison {
  systemPrompt: 'match' | 'changed' | 'unknown'
  tools: 'match' | 'changed' | 'unknown'
  conversationPrefix: 'match' | 'changed' | 'unknown'
  modelOrProvider: 'match' | 'changed' | 'unknown'
  session: 'match' | 'changed' | 'unknown'
}

export interface CacheDiagnosisResult {
  cacheDiagnosis: BotCacheDiagnosis | null
  cacheDiagnosisFactors: BotCacheDiagnosisFactor[]
  isCacheAnomaly: boolean
  elapsedSincePreviousMs: number | null
  ttlHeuristicMs: number
  ttlCaveat: string
  hashComparison: CacheHashComparison
}

function normId(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function compareOptionalHash(current: string | null | undefined, previous: string | null | undefined): 'match' | 'changed' | 'unknown' {
  if (!current || !previous) return 'unknown'
  return current === previous ? 'match' : 'changed'
}

/**
 * Compare current vs previous comparable exchange fingerprints & identity.
 *
 * Dual-hash continuity rule:
 * - Normal turn-N appends satisfy `N.conversationPrefixHash === (N-1).conversationPostResponseHash`.
 * - Non-empty identical prefixes (`N.conversationPrefixHash === (N-1).conversationPrefixHash`) also
 *   count as stable when neither `isNewSession` nor `afterCompaction` occurred and the prefix is non-empty.
 * - Resetting back to `EMPTY_CONVERSATION_PREFIX_HASH` after a prior turn produced a non-empty
 *   `conversationPostResponseHash` is always a conversation prefix change.
 */
export function compareComparableCacheState(
  current: Pick<
    CacheComparableSnapshot,
    | 'sessionId'
    | 'provider'
    | 'model'
    | 'api'
    | 'systemPromptHash'
    | 'toolsHash'
    | 'conversationPrefixHash'
    | 'isNewSession'
    | 'afterCompaction'
  >,
  previous: Pick<
    CacheComparableSnapshot,
    | 'sessionId'
    | 'provider'
    | 'model'
    | 'api'
    | 'systemPromptHash'
    | 'toolsHash'
    | 'conversationPrefixHash'
    | 'conversationPostResponseHash'
  > | null,
): CacheHashComparison {
  if (!previous) {
    return {
      systemPrompt: 'unknown',
      tools: 'unknown',
      conversationPrefix: 'unknown',
      modelOrProvider: 'unknown',
      session: 'unknown',
    }
  }

  const modelOrProvider: 'match' | 'changed' =
    normId(current.provider) !== normId(previous.provider) ||
    normId(current.model) !== normId(previous.model) ||
    normId(current.api) !== normId(previous.api)
      ? 'changed'
      : 'match'

  const session: 'match' | 'changed' | 'unknown' =
    current.isNewSession
      ? 'changed'
      : current.sessionId && previous.sessionId
        ? current.sessionId.trim() === previous.sessionId.trim()
          ? 'match'
          : 'changed'
        : 'unknown'

  const systemPrompt = compareOptionalHash(current.systemPromptHash, previous.systemPromptHash)
  const tools = compareOptionalHash(current.toolsHash, previous.toolsHash)

  let conversationPrefix: 'match' | 'changed' | 'unknown'
  if (current.isNewSession || current.afterCompaction || session === 'changed') {
    conversationPrefix = 'changed'
  } else if (!current.conversationPrefixHash || (!previous.conversationPostResponseHash && !previous.conversationPrefixHash)) {
    conversationPrefix = 'unknown'
  } else if (
    previous.conversationPostResponseHash &&
    current.conversationPrefixHash === previous.conversationPostResponseHash
  ) {
    conversationPrefix = 'match'
  } else if (
    previous.conversationPrefixHash &&
    current.conversationPrefixHash === previous.conversationPrefixHash &&
    current.conversationPrefixHash !== EMPTY_CONVERSATION_PREFIX_HASH
  ) {
    conversationPrefix = 'match'
  } else {
    conversationPrefix = 'changed'
  }

  return {
    systemPrompt,
    tools,
    conversationPrefix,
    modelOrProvider,
    session,
  }
}

/**
 * Deterministic precedence-ordered cache-miss classifier and anomaly detector.
 *
 * Precedence order:
 *   1. `cache_metrics_unavailable`
 *   2. `first_request` / `warmup_expected`
 *   3. `model_or_provider_changed`
 *   4. `conversation_prefix_changed`
 *   5. `system_prompt_changed`
 *   6. `tools_changed`
 *   7. `idle_gap`
 *   8. `provider_cache_miss_with_stable_prefix`
 *
 * Returns `cacheDiagnosis: null` when the exchange achieved a healthy cache hit
 * (or below-threshold prompt with no prior cached baseline and no invalidating change).
 */
export function classifyCacheDiagnosis(input: {
  current: CacheComparableSnapshot
  previous: CacheComparableSnapshot | null
  recentBaseline?: CacheBaselineSummary | null
}): CacheDiagnosisResult {
  const { current, previous, recentBaseline } = input
  const ttlInfo = resolveProviderCacheTtl(current.provider, current.model, current.api)
  const elapsedSincePreviousMs =
    previous !== null ? Math.max(0, Math.round(current.createdAt - (previous.completedAt || previous.createdAt))) : null
  const hashComparison = compareComparableCacheState(current, previous)

  // 1. Unavailable or estimated cache metrics
  if (current.cacheUsageStatus !== 'reported') {
    const factor: BotCacheDiagnosisFactor =
      current.cacheUsageStatus === 'estimated' ? 'cache_usage_estimated' : 'cache_usage_unavailable'
    return {
      cacheDiagnosis: 'cache_metrics_unavailable',
      cacheDiagnosisFactors: ['cache_metrics_unavailable', factor],
      isCacheAnomaly: false,
      elapsedSincePreviousMs,
      ttlHeuristicMs: ttlInfo.ttlMs,
      ttlCaveat: ttlInfo.caveat,
      hashComparison,
    }
  }

  // 2. First comparable request for this (bot, source)
  if (!previous) {
    const factors: BotCacheDiagnosisFactor[] = ['first_request']
    if (current.cacheWriteTokens > 0 && current.cacheReadTokens === 0) {
      factors.push('warmup_expected')
    }
    return {
      cacheDiagnosis: 'first_request',
      cacheDiagnosisFactors: factors,
      isCacheAnomaly: false,
      elapsedSincePreviousMs: null,
      ttlHeuristicMs: ttlInfo.ttlMs,
      ttlCaveat: ttlInfo.caveat,
      hashComparison,
    }
  }

  // Collect all structural and timing factors in deterministic order
  const factors: BotCacheDiagnosisFactor[] = []
  const addFactor = (f: BotCacheDiagnosisFactor) => {
    if (!factors.includes(f)) factors.push(f)
  }

  if (hashComparison.modelOrProvider === 'changed') {
    addFactor('model_or_provider_changed')
  }
  if (hashComparison.conversationPrefix === 'changed') {
    addFactor('conversation_prefix_changed')
    if (current.isNewSession) addFactor('new_session')
    if (hashComparison.session === 'changed' && !current.isNewSession) addFactor('session_changed')
    if (current.afterCompaction) addFactor('after_compaction')
    if (!current.isNewSession && !current.afterCompaction && hashComparison.session !== 'changed') {
      addFactor('prefix_hash_mismatch')
    }
  }
  if (hashComparison.systemPrompt === 'changed') {
    addFactor('system_prompt_changed')
  }
  if (hashComparison.tools === 'changed') {
    addFactor('tools_changed')
  }
  const isIdleGap = elapsedSincePreviousMs !== null && elapsedSincePreviousMs > ttlInfo.ttlMs
  if (isIdleGap) {
    addFactor('idle_gap')
  }

  const isZeroReadMiss = current.promptInputTokens > 0 && current.cacheReadTokens === 0
  const previousHadCachedBaseline = previous.cacheReadTokens > 0 || previous.cacheWriteTokens > 0
  const isSharpDrop =
    previous.cacheHitRate !== null &&
    current.cacheHitRate !== null &&
    previous.cacheHitRate >= CACHE_DIAGNOSIS_THRESHOLDS.minBaselineHitRateForSharpDrop &&
    previous.cacheHitRate - current.cacheHitRate >= CACHE_DIAGNOSIS_THRESHOLDS.sharpHitRateDropDelta &&
    current.cacheHitRate <= CACHE_DIAGNOSIS_THRESHOLDS.maxCurrentHitRateForSharpDrop

  const isSustainedDegradation =
    recentBaseline !== null &&
    recentBaseline !== undefined &&
    recentBaseline.sampleCount >= CACHE_DIAGNOSIS_THRESHOLDS.minRecentBaselineSamples &&
    recentBaseline.avgHitRate !== null &&
    recentBaseline.avgHitRate >= CACHE_DIAGNOSIS_THRESHOLDS.minSustainedBaselineHitRate &&
    current.cacheHitRate !== null &&
    recentBaseline.avgHitRate - current.cacheHitRate >= CACHE_DIAGNOSIS_THRESHOLDS.sustainedBaselineDropDelta

  const hasMissOrDrop = isZeroReadMiss || isSharpDrop || isSustainedDegradation
  const isOkStatus = (current.status ?? 'ok') === 'ok'

  if (!hasMissOrDrop) {
    return {
      cacheDiagnosis: null,
      cacheDiagnosisFactors: factors,
      isCacheAnomaly: false,
      elapsedSincePreviousMs,
      ttlHeuristicMs: ttlInfo.ttlMs,
      ttlCaveat: ttlInfo.caveat,
      hashComparison,
    }
  }

  // Deterministic precedence across concrete miss causes
  if (hashComparison.modelOrProvider === 'changed') {
    return {
      cacheDiagnosis: 'model_or_provider_changed',
      cacheDiagnosisFactors: factors,
      isCacheAnomaly: false,
      elapsedSincePreviousMs,
      ttlHeuristicMs: ttlInfo.ttlMs,
      ttlCaveat: ttlInfo.caveat,
      hashComparison,
    }
  }

  if (hashComparison.conversationPrefix === 'changed') {
    return {
      cacheDiagnosis: 'conversation_prefix_changed',
      cacheDiagnosisFactors: factors,
      isCacheAnomaly: false,
      elapsedSincePreviousMs,
      ttlHeuristicMs: ttlInfo.ttlMs,
      ttlCaveat: ttlInfo.caveat,
      hashComparison,
    }
  }

  if (hashComparison.systemPrompt === 'changed') {
    const sustainedAnomaly = Boolean(isOkStatus && isSustainedDegradation && recentBaseline?.previousWasDegraded)
    if (sustainedAnomaly) addFactor('sustained_degradation')
    return {
      cacheDiagnosis: 'system_prompt_changed',
      cacheDiagnosisFactors: factors,
      isCacheAnomaly: sustainedAnomaly,
      elapsedSincePreviousMs,
      ttlHeuristicMs: ttlInfo.ttlMs,
      ttlCaveat: ttlInfo.caveat,
      hashComparison,
    }
  }

  if (hashComparison.tools === 'changed') {
    const sustainedAnomaly = Boolean(isOkStatus && isSustainedDegradation && recentBaseline?.previousWasDegraded)
    if (sustainedAnomaly) addFactor('sustained_degradation')
    return {
      cacheDiagnosis: 'tools_changed',
      cacheDiagnosisFactors: factors,
      isCacheAnomaly: sustainedAnomaly,
      elapsedSincePreviousMs,
      ttlHeuristicMs: ttlInfo.ttlMs,
      ttlCaveat: ttlInfo.caveat,
      hashComparison,
    }
  }

  if (isIdleGap) {
    return {
      cacheDiagnosis: 'idle_gap',
      cacheDiagnosisFactors: factors,
      isCacheAnomaly: false,
      elapsedSincePreviousMs,
      ttlHeuristicMs: ttlInfo.ttlMs,
      ttlCaveat: ttlInfo.caveat,
      hashComparison,
    }
  }

  // Stable prefix, same model/provider/API, unchanged system & tools, within TTL
  if (!previousHadCachedBaseline && !isSustainedDegradation) {
    if (current.cacheWriteTokens > 0 && current.cacheReadTokens === 0) {
      addFactor('warmup_expected')
      return {
        cacheDiagnosis: 'warmup_expected',
        cacheDiagnosisFactors: factors,
        isCacheAnomaly: false,
        elapsedSincePreviousMs,
        ttlHeuristicMs: ttlInfo.ttlMs,
        ttlCaveat: ttlInfo.caveat,
        hashComparison,
      }
    }
    // Neither prior nor current request hit/wrote cache (e.g. prompt below provider minimum cacheable tokens).
    return {
      cacheDiagnosis: null,
      cacheDiagnosisFactors: factors,
      isCacheAnomaly: false,
      elapsedSincePreviousMs,
      ttlHeuristicMs: ttlInfo.ttlMs,
      ttlCaveat: ttlInfo.caveat,
      hashComparison,
    }
  }

  // Provider-side cache miss or sharp/sustained degradation despite stable prefix & within TTL
  addFactor('provider_cache_miss_with_stable_prefix')
  if (isSustainedDegradation) addFactor('sustained_degradation')
  return {
    cacheDiagnosis: 'provider_cache_miss_with_stable_prefix',
    cacheDiagnosisFactors: factors,
    isCacheAnomaly: isOkStatus,
    elapsedSincePreviousMs,
    ttlHeuristicMs: ttlInfo.ttlMs,
    ttlCaveat: ttlInfo.caveat,
    hashComparison,
  }
}

/** Parse persisted `cache_diagnosis_factors_json` safely. */
export function parseCacheDiagnosisFactors(raw: unknown): BotCacheDiagnosisFactor[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is BotCacheDiagnosisFactor => typeof v === 'string' && v.trim().length > 0)
  }
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is BotCacheDiagnosisFactor => typeof v === 'string' && v.trim().length > 0)
  } catch {
    return []
  }
}

/** Format a cache hit rate as a percentage or explicit `N/A` when unavailable/unreported. */
export function formatCacheHitRate(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return 'N/A'
  return `${(ratio * 100).toFixed(1).replace(/\.0$/, '')}%`
}

/** Human-readable label for a cache usage status. */
export function formatCacheUsageStatusLabel(status: BotCacheUsageStatus | null | undefined): string {
  switch (status) {
    case 'reported':
      return 'Reported'
    case 'unavailable':
      return 'Unavailable'
    case 'estimated':
      return 'Estimated'
    default:
      return 'Legacy / N/A'
  }
}

/** Human-readable label for a primary cache diagnosis or healthy hit. */
export function formatCacheDiagnosisLabel(diagnosis: BotCacheDiagnosis | null | undefined): string {
  switch (diagnosis) {
    case 'cache_metrics_unavailable':
      return 'Cache metrics unavailable'
    case 'first_request':
      return 'First comparable request'
    case 'warmup_expected':
      return 'Expected cache warm-up'
    case 'model_or_provider_changed':
      return 'Model or provider changed'
    case 'conversation_prefix_changed':
      return 'Conversation prefix changed'
    case 'system_prompt_changed':
      return 'System prompt changed'
    case 'tools_changed':
      return 'Tools changed'
    case 'idle_gap':
      return 'Idle gap (TTL exceeded)'
    case 'provider_cache_miss_with_stable_prefix':
      return 'Provider cache miss (stable prefix)'
    default:
      return 'Healthy cache hit'
  }
}

/** Human-readable label for a contributing diagnosis factor. */
export function formatCacheDiagnosisFactorLabel(factor: BotCacheDiagnosisFactor | string): string {
  switch (factor) {
    case 'cache_usage_estimated':
      return 'Token usage estimated (not provider-reported)'
    case 'cache_usage_unavailable':
      return 'Provider did not report cache token metrics'
    case 'new_session':
      return 'New conversation / session reset'
    case 'session_changed':
      return 'Session ID changed'
    case 'after_compaction':
      return 'Conversation compacted'
    case 'prefix_hash_mismatch':
      return 'Earlier conversation prefix diverged'
    case 'sustained_degradation':
      return 'Sustained drop vs recent comparable baseline'
    default:
      return isBotCacheDiagnosis(factor) ? formatCacheDiagnosisLabel(factor) : factor.replace(/[_-]+/g, ' ')
  }
}

/** Concise elapsed duration formatter for cache TTL comparisons. */
export function formatElapsedSincePrevious(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1_000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1).replace(/\.0$/, '')}s`
  const totalSec = Math.round(ms / 1_000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`
}

// ============================================================================
// Dashboard & Inspector Cache Observability DTOs
// ============================================================================

export interface BotMetricsCacheAnomalyRow {
  exchangeId: string
  botId: string
  botName: string
  traceId: string
  turnId: string
  source: BotAiExchangeSource
  provider: string | null
  model: string | null
  api: string | null
  createdAt: number
  promptInputTokens: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  cacheHitRate: number | null
  previousComparableExchangeId: string | null
  previousCacheHitRate: number | null
  elapsedSincePreviousMs: number | null
  cacheDiagnosis: BotCacheDiagnosis | null
  cacheDiagnosisFactors: BotCacheDiagnosisFactor[]
  hasRetainedExchange: boolean
}

export interface BotExchangeCacheComparableSummary {
  exchangeId: string
  botId: string
  botName: string
  sessionId: string | null
  traceId: string
  turnId: string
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
  errorCategory: string | null
  errorMessage: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  totalTokens: number
  promptInputTokens: number
  usageSource: 'provider' | 'estimated' | 'partial'
  cacheUsageStatus: BotCacheUsageStatus | null
  cacheHitRate: number | null
  cacheSavingsUsd: number | null
  totalCostUsd: number | null
  costSource: 'provider' | 'model_price' | 'unknown'
  systemPromptHash: string | null
  toolsHash: string | null
  conversationPrefixHash: string | null
  conversationPostResponseHash: string | null
  isNewSession: boolean
  afterCompaction: boolean
  hasRetainedExchange: boolean
}

export interface BotExchangeCacheDiagnosisDetail {
  exchange: BotExchangeCacheComparableSummary
  previousComparable: BotExchangeCacheComparableSummary | null
  previousComparableExchangeId: string | null
  elapsedSincePreviousMs: number | null
  ttlHeuristicMs: number
  ttlCaveat: string
  cacheDiagnosis: BotCacheDiagnosis | null
  cacheDiagnosisFactors: BotCacheDiagnosisFactor[]
  isCacheAnomaly: boolean
  hashComparison: CacheHashComparison
  /** True when the metric row predates v36 cache fingerprinting/diagnosis columns. */
  isLegacyMetricRow: boolean
}
