/**
 * Prompt-cache session affinity resolution, strict affinity-only fallback,
 * and persistent learned-suppression storage (`<agentDir>/affinity-suppression.json`).
 */
import crypto from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type {
  BotAiExchangeAffinityDiagnostics,
  BotAiExchangeAffinityFormat,
} from '../shared/botAiExchanges'
import {
  effectivePromptCacheAffinity,
  isPromptCacheAffinityApi,
  validPromptCacheAffinity,
} from '../shared/settings'
import type { AiPromptCacheAffinity, AiProviderConfig, AiSettings } from '../shared/types'
import { logger } from './log'
import { redact } from './logFile'

const log = logger('ai-affinity')

export const AFFINITY_SUPPRESSION_FILENAME = 'affinity-suppression.json'
export const MAX_AFFINITY_SUPPRESSION_ENTRIES = 200

/** Allowlisted affinity header names sent by Pi's OpenAI adapters. */
export const AFFINITY_HEADER_NAMES: ReadonlySet<string> = new Set([
  'session_id',
  'session-id',
  'x-session-affinity',
  'x-client-request-id',
  'x-session-id',
])

/** All affinity field/header names recognized for strict 400/422 fallback matching. */
export const AFFINITY_REJECTION_TOKENS: ReadonlySet<string> = new Set([
  'prompt_cache_key',
  'session_id',
  'session-id',
  'x-session-affinity',
  'x-client-request-id',
  'x-session-id',
])

const AFFINITY_FIELD_OR_HEADER_RE =
  /(?<![a-z0-9_-])(prompt_cache_key|session_id|session-id|x-session-affinity|x-client-request-id|x-session-id)(?![a-z0-9_-])/i

const ABORT_OR_TIMEOUT_RE = /\b(?:aborted|abort\s*error|timed\s*out|timeout)\b/i

/** Generic replacement for non-lazy error text that would otherwise leak affinity field/header tokens. */
export const REDACTED_AFFINITY_ERROR_TEXT = 'Provider rejected request parameters.'

/** True when `text` explicitly mentions any of the six OpenAI prompt-cache affinity field/header tokens. */
export function containsAffinityToken(text: string): boolean {
  return AFFINITY_FIELD_OR_HEADER_RE.test(text)
}

/**
 * Scrub affinity field/header names and rejection text from non-lazy-detail error strings
 * (summaries, activity IPC, metrics diagnosis, and diagnostic logs).
 */
export function sanitizeNonLazyAffinityError(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!trimmed) return null
  return containsAffinityToken(trimmed) ? REDACTED_AFFINITY_ERROR_TEXT : trimmed
}

const NON_RETRYABLE_STATUS_PREFIX_RE =
  /^(?:[^:\n]{0,80}\()?(401|403|404|408|409|429|5\d\d)(?:\):|\s|:)|\bstatus(?: code)?\s*[:=]?\s*(401|403|404|408|409|429|5\d\d)\b/i

const RETRYABLE_AFFINITY_STATUS_RE =
  /^(?:[^:\n]{0,80}\()?(400|422)(?:\):|\s|:)|\bstatus(?: code)?\s*[:=]?\s*(400|422)\b/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** True when a URL targets OpenRouter (including regional subdomains). */
export function isOpenRouterBaseUrl(baseUrl: string | undefined | null): boolean {
  if (!baseUrl) return false
  const trimmed = baseUrl.trim()
  if (!trimmed) return false
  try {
    const host = new URL(trimmed).hostname.toLowerCase()
    return host === 'openrouter.ai' || host.endsWith('.openrouter.ai')
  } catch {
    return trimmed.toLowerCase().includes('openrouter.ai')
  }
}

/** Canonicalize a provider base URL for suppression keying and invalidation. */
export function canonicalizeAffinityBaseUrl(baseUrl: string | undefined | null): string {
  const trimmed = (baseUrl ?? '').trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    const protocol = parsed.protocol.toLowerCase()
    const hostname = parsed.hostname.toLowerCase()
    const isDefaultPort =
      (protocol === 'https:' && parsed.port === '443') ||
      (protocol === 'http:' && parsed.port === '80')
    const portPart = parsed.port && !isDefaultPort ? `:${parsed.port}` : ''
    const pathname = parsed.pathname.replace(/\/+$/, '')
    return `${protocol}//${hostname}${portPart}${pathname}${parsed.search}`
  } catch {
    return trimmed.replace(/\/+$/, '')
  }
}

export interface AffinitySuppressionKey {
  providerId: string
  baseUrl: string
  api: string
  modelId: string
}

export interface AffinitySuppressionEntry extends AffinitySuppressionKey {
  mode: AiPromptCacheAffinity
  httpStatus: 400 | 422
  matchedToken: string
  reason: string
  suppressedAt: number
  lastUsedAt: number
}

interface AffinitySuppressionFile {
  version: 1
  entries: AffinitySuppressionEntry[]
}

export function canonicalAffinitySuppressionKey(key: AffinitySuppressionKey): string {
  return JSON.stringify([
    key.providerId.trim(),
    canonicalizeAffinityBaseUrl(key.baseUrl),
    key.api.trim(),
    key.modelId.trim(),
  ])
}

/**
 * Non-clobbering per-`model.api` compat merge for prompt-cache affinity.
 *
 * - Never attaches OpenAI affinity compat keys to native Anthropic, Google/Gemini,
 *   Bedrock, Mistral, or other non-OpenAI APIs.
 * - Preserves all existing non-affinity compat fields on every model.
 * - Never adds `sendSessionAffinityHeaders` to `openai-responses` models.
 */
export function mergePromptCacheAffinityCompat(input: {
  providerKind: 'builtin' | 'custom'
  api: string | undefined
  mode: AiPromptCacheAffinity
  baseUrl?: string
  existingCompat?: unknown
}): Record<string, unknown> | undefined {
  const base = isRecord(input.existingCompat) ? { ...input.existingCompat } : undefined
  if (!isPromptCacheAffinityApi(input.api)) {
    return base
  }

  if (input.mode === 'auto') {
    if (input.providerKind === 'builtin') {
      // Built-in providers keep Pi SDK's curated catalog/auto-detected defaults.
      return base
    }
    const format: BotAiExchangeAffinityFormat = isOpenRouterBaseUrl(input.baseUrl) ? 'openrouter' : 'openai'
    if (input.api === 'openai-completions') {
      return {
        ...(base ?? {}),
        promptCacheKeyMode: 'enabled',
        sendSessionAffinityHeaders: true,
        sessionAffinityFormat: format,
      }
    }
    return {
      ...(base ?? {}),
      promptCacheKeyMode: 'enabled',
      sessionAffinityFormat: format,
    }
  }

  if (input.mode === 'off') {
    if (input.api === 'openai-completions') {
      return {
        ...(base ?? {}),
        promptCacheKeyMode: 'disabled',
        sendSessionAffinityHeaders: false,
      }
    }
    return {
      ...(base ?? {}),
      promptCacheKeyMode: 'disabled',
    }
  }

  const explicitFormat: BotAiExchangeAffinityFormat = input.mode === 'openrouter' ? 'openrouter' : 'openai'
  if (input.api === 'openai-completions') {
    return {
      ...(base ?? {}),
      promptCacheKeyMode: 'enabled',
      sendSessionAffinityHeaders: true,
      sessionAffinityFormat: explicitFormat,
    }
  }
  return {
    ...(base ?? {}),
    promptCacheKeyMode: 'enabled',
    sessionAffinityFormat: explicitFormat,
  }
}

/** Return a copy of `headers` without session-affinity headers, preserving all others. */
export function stripAffinityHeaders<V extends string | null>(
  headers: Record<string, V> | undefined,
): Record<string, V> | undefined {
  if (!headers) return undefined
  const filtered: Record<string, V> = {}
  let count = 0
  for (const [key, value] of Object.entries(headers)) {
    if (AFFINITY_HEADER_NAMES.has(key.trim().toLowerCase())) continue
    filtered[key] = value
    count++
  }
  return count > 0 ? filtered : undefined
}

/** Return a shallow model copy with prompt-cache affinity disabled and model-level affinity headers stripped. */
export function withAffinityDisabledModel<
  T extends { api?: string; compat?: unknown; headers?: Record<string, string | null> },
>(model: T): T {
  if (!isPromptCacheAffinityApi(model.api)) return model
  const existing = isRecord(model.compat) ? model.compat : {}
  const cleanedHeaders = model.headers ? stripAffinityHeaders(model.headers) : undefined
  const next: Record<string, unknown> = {
    ...model,
    compat:
      model.api === 'openai-completions'
        ? {
            ...existing,
            promptCacheKeyMode: 'disabled',
            sendSessionAffinityHeaders: false,
          }
        : {
            ...existing,
            promptCacheKeyMode: 'disabled',
          },
  }
  if (model.headers !== undefined) {
    if (cleanedHeaders) next.headers = cleanedHeaders
    else delete next.headers
  }
  return next as T
}

type AffinityOptionsLike = {
  sessionId?: string
  headers?: Record<string, string | null>
  transformHeaders?: (
    headers: Record<string, string | null>,
  ) => Record<string, string | null> | Promise<Record<string, string | null>>
}

/**
 * Return a shallow options copy with `sessionId` omitted, request-option affinity headers stripped,
 * and `transformHeaders` chained to strip provider-level affinity headers merged by Pi SDK.
 */
export function withAffinityDisabledOptions<T extends AffinityOptionsLike | undefined>(
  options: T,
): NonNullable<T> {
  const next: Record<string, unknown> = { ...(options ?? {}) }
  delete next.sessionId
  if (options?.headers) {
    const cleaned = stripAffinityHeaders(options.headers)
    if (cleaned) next.headers = cleaned
    else delete next.headers
  }
  const previousTransform = options?.transformHeaders
  next.transformHeaders = async (headers: Record<string, string | null>) => {
    const resolved = previousTransform ? await previousTransform(headers) : headers
    return stripAffinityHeaders(resolved) ?? {}
  }
  return next as NonNullable<T>
}

export interface AffinityRequestPlan {
  willSendAffinity: boolean
  suppressRequest: boolean
  mode: AiPromptCacheAffinity
  key: AffinitySuppressionKey | null
  diagnostics: BotAiExchangeAffinityDiagnostics
}

/** Decide how affinity applies to one outgoing model request and build initial diagnostics. */
export function planRequestAffinity(input: {
  model: { provider?: string; id?: string; api?: string; baseUrl?: string; compat?: unknown } | undefined
  provider?: Pick<AiProviderConfig, 'kind' | 'promptCacheAffinity'>
  options?: { sessionId?: string; cacheRetention?: string }
  isCompaction: boolean
  suppression?: AffinitySuppressionEntry | null
}): AffinityRequestPlan {
  const mode = effectivePromptCacheAffinity(input.provider)
  const model = input.model
  const api = model?.api
  const providerId = model?.provider?.trim() ?? ''
  const modelId = model?.id?.trim() ?? ''
  const baseUrl = canonicalizeAffinityBaseUrl(model?.baseUrl)
  const key: AffinitySuppressionKey | null =
    providerId && modelId && isPromptCacheAffinityApi(api)
      ? { providerId, baseUrl, api, modelId }
      : null

  if (!isPromptCacheAffinityApi(api)) {
    return {
      willSendAffinity: false,
      suppressRequest: false,
      mode,
      key: null,
      diagnostics: {
        status: 'unsupported',
        mode,
        reason: 'unsupported_api',
      },
    }
  }

  if (input.isCompaction) {
    return {
      willSendAffinity: false,
      suppressRequest: true,
      mode,
      key,
      diagnostics: {
        status: 'omitted',
        mode,
        reason: 'compaction',
        promptCacheKeySent: false,
        affinityHeadersSent: [],
      },
    }
  }

  const sessionId = typeof input.options?.sessionId === 'string' ? input.options.sessionId.trim() : ''
  if (!sessionId || input.options?.cacheRetention === 'none') {
    return {
      willSendAffinity: false,
      suppressRequest: false,
      mode,
      key,
      diagnostics: {
        status: 'omitted',
        mode,
        reason: 'no_session',
        promptCacheKeySent: false,
        affinityHeadersSent: [],
      },
    }
  }

  if (mode === 'off') {
    return {
      willSendAffinity: false,
      suppressRequest: true,
      mode: 'off',
      key,
      diagnostics: {
        status: 'disabled',
        mode: 'off',
        reason: 'configured_off',
        promptCacheKeySent: false,
        affinityHeadersSent: [],
      },
    }
  }

  if (input.suppression && input.suppression.mode === mode) {
    return {
      willSendAffinity: false,
      suppressRequest: true,
      mode,
      key,
      diagnostics: {
        status: 'suppressed',
        mode,
        reason: 'learned_suppression',
        matchedToken: input.suppression.matchedToken,
        rejectedStatus: input.suppression.httpStatus,
        learnedSuppression: true,
        promptCacheKeySent: false,
        affinityHeadersSent: [],
      },
    }
  }

  const compat = isRecord(model?.compat) ? model.compat : {}
  const isOpenRouter = providerId === 'openrouter' || isOpenRouterBaseUrl(model?.baseUrl)
  const rawFormat = compat.sessionAffinityFormat
  const format: BotAiExchangeAffinityFormat =
    rawFormat === 'openai' || rawFormat === 'openai-nosession' || rawFormat === 'openrouter'
      ? rawFormat
      : isOpenRouter
        ? 'openrouter'
        : 'openai'

  if (api === 'openai-completions') {
    const sendHeaders =
      typeof compat.sendSessionAffinityHeaders === 'boolean'
        ? compat.sendSessionAffinityHeaders
        : isOpenRouter
    const promptCacheKeyMode =
      compat.promptCacheKeyMode === 'enabled' ||
      compat.promptCacheKeyMode === 'disabled' ||
      compat.promptCacheKeyMode === 'auto'
        ? compat.promptCacheKeyMode
        : 'auto'
    const cacheRetention = input.options?.cacheRetention ?? 'short'
    const supportsLong = compat.supportsLongCacheRetention !== false
    const sendBodyKey =
      promptCacheKeyMode === 'enabled' ||
      (promptCacheKeyMode === 'auto' &&
        ((model?.baseUrl ?? '').includes('api.openai.com') || (cacheRetention === 'long' && supportsLong)))
    const headersSent = !sendHeaders
      ? []
      : format === 'openrouter'
        ? ['x-session-id']
        : format === 'openai-nosession'
          ? ['x-client-request-id', 'x-session-affinity']
          : ['session_id', 'x-client-request-id', 'x-session-affinity']

    if (!sendBodyKey && headersSent.length === 0) {
      return {
        willSendAffinity: false,
        suppressRequest: false,
        mode,
        key,
        diagnostics: {
          status: 'omitted',
          mode,
          reason: 'auto_inactive',
          promptCacheKeySent: false,
          affinityHeadersSent: [],
        },
      }
    }

    return {
      willSendAffinity: true,
      suppressRequest: false,
      mode,
      key,
      diagnostics: {
        status: 'sent',
        mode,
        format,
        promptCacheKeySent: sendBodyKey,
        affinityHeadersSent: headersSent,
      },
    }
  }

  // openai-responses
  const promptCacheKeyMode =
    compat.promptCacheKeyMode === 'enabled' ||
    compat.promptCacheKeyMode === 'disabled' ||
    compat.promptCacheKeyMode === 'auto'
      ? compat.promptCacheKeyMode
      : 'auto'
  const sendBodyKey = promptCacheKeyMode !== 'disabled'
  const headersSent =
    format === 'openrouter'
      ? ['x-session-id']
      : format === 'openai-nosession'
        ? ['x-client-request-id']
        : ['session-id', 'x-client-request-id']

  return {
    willSendAffinity: sendBodyKey || headersSent.length > 0,
    suppressRequest: false,
    mode,
    key,
    diagnostics: {
      status: sendBodyKey || headersSent.length > 0 ? 'sent' : 'omitted',
      mode,
      format,
      promptCacheKeySent: sendBodyKey,
      affinityHeadersSent: headersSent,
    },
  }
}

export interface AffinityRejectionMatch {
  httpStatus: 400 | 422
  matchedToken: string
}

/**
 * Strictly classify whether an Attempt 1 failure is an HTTP 400/422 rejection
 * that explicitly references an affinity field or header.
 */
export function classifyAffinityRejectionError(input: {
  observedHttpStatus: number | null
  errorStatus?: number | null
  errorMessage: string
  aborted?: boolean
}): AffinityRejectionMatch | null {
  if (input.aborted) return null
  const message = (input.errorMessage ?? '').trim()
  if (!message) return null
  // Abort/timeout classification wins unconditionally, even if an HTTP 400/422 status was observed.
  if (ABORT_OR_TIMEOUT_RE.test(message)) {
    return null
  }

  let httpStatus: 400 | 422 | null = null
  if (input.observedHttpStatus !== null && input.observedHttpStatus !== undefined) {
    if (input.observedHttpStatus !== 400 && input.observedHttpStatus !== 422) return null
    httpStatus = input.observedHttpStatus
  } else if (typeof input.errorStatus === 'number' && Number.isFinite(input.errorStatus)) {
    const floored = Math.floor(input.errorStatus)
    if (floored !== 400 && floored !== 422) return null
    httpStatus = floored
  } else {
    if (NON_RETRYABLE_STATUS_PREFIX_RE.test(message)) return null
    const statusMatch = RETRYABLE_AFFINITY_STATUS_RE.exec(message)
    const rawCode = statusMatch?.[1] ?? statusMatch?.[2]
    if (rawCode !== '400' && rawCode !== '422') return null
    httpStatus = Number(rawCode) as 400 | 422
  }

  const tokenMatch = AFFINITY_FIELD_OR_HEADER_RE.exec(message)
  if (!tokenMatch?.[1]) return null
  const matchedToken = tokenMatch[1].toLowerCase()
  if (!AFFINITY_REJECTION_TOKENS.has(matchedToken)) return null

  return { httpStatus, matchedToken }
}

function extractErrorStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object') return null
  const rec = error as Record<string, unknown>
  if (typeof rec.status === 'number' && Number.isFinite(rec.status)) return Math.floor(rec.status)
  if (typeof rec.statusCode === 'number' && Number.isFinite(rec.statusCode)) return Math.floor(rec.statusCode)
  return null
}

function hasAssistantOutputOrTokens(message: unknown): boolean {
  if (!isRecord(message)) return false
  if (Array.isArray(message.content) && message.content.length > 0) return true
  if (isRecord(message.usage)) {
    const outputTokens = typeof message.usage.output === 'number' ? message.usage.output : 0
    if (outputTokens > 0) return true
  }
  return false
}

export interface AssistantStreamLike<TEvent = Record<string, unknown>, TMessage = unknown> {
  [Symbol.asyncIterator](): AsyncIterator<TEvent>
  /** Producer-driven final result promise that settles independently of consumer iteration. */
  result(): Promise<TMessage>
}

export interface AffinityFallbackStreamOptions<TEvent extends { type?: string } = { type?: string; [key: string]: unknown }, TMessage = unknown> {
  signal?: AbortSignal
  /** Start Attempt 1 (with affinity). */
  startAttempt1: () => AssistantStreamLike<TEvent, TMessage> | Promise<AssistantStreamLike<TEvent, TMessage>>
  /** Start Attempt 2 (without affinity) — called at most once. */
  startAttempt2: () => AssistantStreamLike<TEvent, TMessage> | Promise<AssistantStreamLike<TEvent, TMessage>>
  /** Latest HTTP status observed on Attempt 1 (via fetch/onResponse), or null if none observed. */
  getAttempt1HttpStatus: () => number | null
  /** Called once right before Attempt 2 starts when strict affinity fallback triggers. */
  onFallbackTriggered?: (match: AffinityRejectionMatch, errorMessage: string) => void
  /** Called once after Attempt 2 finishes (either succeeded or failed). */
  onFallbackSettled?: (succeeded: boolean) => void
  /** Internal completion observer (does not trigger `.result()` auto-draining). */
  onComplete?: (message: TMessage) => void
  /** Internal error observer (does not trigger `.result()` auto-draining). */
  onError?: (error: unknown) => void
}

function extractStreamErrorMessage(event: Record<string, unknown>): {
  aborted: boolean
  message: string
  hasOutput: boolean
} {
  const errObj = isRecord(event.error) ? event.error : null
  const reason = typeof event.reason === 'string' ? event.reason : undefined
  const stopReason = typeof errObj?.stopReason === 'string' ? errObj.stopReason : undefined
  const aborted = reason === 'aborted' || stopReason === 'aborted'
  const message =
    typeof errObj?.errorMessage === 'string'
      ? errObj.errorMessage
      : typeof errObj?.message === 'string'
        ? errObj.message
        : ''
  return {
    aborted,
    message,
    hasOutput: hasAssistantOutputOrTokens(errObj),
  }
}

/**
 * Pull-aware stream wrapper that enforces strict affinity-only fallback:
 * - Yields events 1-to-1 on consumer pull (true pull-driven backpressure).
 * - Holds only an initial `start` event until the first content/terminal event so
 *   a pre-stream 400/422 affinity rejection retries cleanly without leaking Attempt 1
 *   error events to the consumer.
 * - Never retries after any output/tokens, on abort/timeout, or on non-affinity errors.
 * - Supports both `for await (const ev of stream)` and direct `await stream.result()`.
 */
export function createAffinityFallbackStream<
  TEvent extends { type?: string; [key: string]: unknown } = { type?: string; [key: string]: unknown },
  TMessage = unknown,
>(opts: AffinityFallbackStreamOptions<TEvent, TMessage>): AssistantStreamLike<TEvent, TMessage> {
  let resolveFinal!: (value: TMessage) => void
  let rejectFinal!: (reason: unknown) => void
  let finalSettled = false
  const finalPromise = new Promise<TMessage>((resolve, reject) => {
    resolveFinal = (value) => {
      if (finalSettled) return
      finalSettled = true
      resolve(value)
      try {
        opts.onComplete?.(value)
      } catch {
        // Observation must never interfere.
      }
    }
    rejectFinal = (reason) => {
      if (finalSettled) return
      finalSettled = true
      reject(reason)
      try {
        opts.onError?.(reason)
      } catch {
        // Observation must never interfere.
      }
    }
  })
  // Prevent unhandled rejection warnings when callers only consume via `for await`.
  finalPromise.catch(() => undefined)

  interface CommittedStream {
    stream: AssistantStreamLike<TEvent, TMessage>
    iter: AsyncIterator<TEvent> | null
    buffered: TEvent[]
    isFallbackAttempt: boolean
    iterExhausted: boolean
  }

  const isTerminalEvent = (event: TEvent): boolean => {
    const eventType = typeof event?.type === 'string' ? event.type : ''
    return eventType === 'done' || eventType === 'error'
  }

  const makeClosedError = (): Error => new Error('Stream closed before producing a final result')

  let fallbackTriggered = false
  let fallbackSettledNotified = false
  const settleFallbackOnce = (succeeded: boolean): void => {
    if (!fallbackTriggered || fallbackSettledNotified) return
    fallbackSettledNotified = true
    try {
      opts.onFallbackSettled?.(succeeded)
    } catch {
      // Observation must never interfere.
    }
  }
  const settleFallbackFromMessage = (msg: TMessage | undefined): void => {
    const succeeded = isRecord(msg) && msg.stopReason !== 'error' && msg.stopReason !== 'aborted'
    settleFallbackOnce(succeeded)
  }

  const triggerCloseIterator = (iter: AsyncIterator<TEvent> | null | undefined): void => {
    if (!iter?.return) return
    try {
      void Promise.resolve(iter.return()).catch(() => undefined)
    } catch {
      // Ignore cleanup errors.
    }
  }

  let decisionPromise: Promise<CommittedStream> | null = null
  let activeDecisionIter: AsyncIterator<TEvent> | null = null
  let committedRef: CommittedStream | null = null
  let committedResultPromise: Promise<void> | null = null
  let iteratorClaimed = false
  let closedByConsumer = false
  let resultRequested = false

  const CLOSED_SENTINEL = Symbol('stream-closed')
  let notifyClosed!: () => void
  const closedPromise = new Promise<typeof CLOSED_SENTINEL>((resolve) => {
    notifyClosed = () => resolve(CLOSED_SENTINEL)
  })
  const raceWithClose = <T>(promise: Promise<T>): Promise<T | typeof CLOSED_SENTINEL> => {
    if (closedByConsumer) return Promise.resolve(CLOSED_SENTINEL)
    return Promise.race([promise, closedPromise])
  }

  /**
   * Synchronously check closed state before invoking inner work, returning a
   * settled-error-safe promise with no unguarded microtask deferral.
   */
  const invokeIfOpen = <T>(fn: () => T | PromiseLike<T>): Promise<T> => {
    if (closedByConsumer) {
      const closed = Promise.reject(makeClosedError())
      closed.catch(() => undefined)
      return closed
    }
    try {
      const promise = Promise.resolve(fn())
      promise.catch(() => undefined)
      return promise
    } catch (error) {
      const rejected = Promise.reject(error)
      rejected.catch(() => undefined)
      return rejected
    }
  }

  const closeDecisionIterOnce = (): void => {
    if (!activeDecisionIter) return
    const iterToClose = activeDecisionIter
    activeDecisionIter = null
    triggerCloseIterator(iterToClose)
  }

  const closeCommittedIterOnce = (committed: CommittedStream): void => {
    const iterToClose = committed.iter
    committed.iter = null
    committed.iterExhausted = true
    triggerCloseIterator(iterToClose)
  }

  const ensureCommittedResult = (committed: CommittedStream): Promise<void> => {
    if (finalSettled || closedByConsumer) return Promise.resolve()
    if (!committedResultPromise) {
      committedResultPromise = (async () => {
        if (finalSettled || closedByConsumer) return
        const innerResultPromise = invokeIfOpen(() => committed.stream.result())
        try {
          const msgOrClosed = await raceWithClose(innerResultPromise)
          if (msgOrClosed === CLOSED_SENTINEL || closedByConsumer || finalSettled) return
          if (committed.isFallbackAttempt) settleFallbackFromMessage(msgOrClosed)
          resolveFinal(msgOrClosed)
        } catch (error) {
          if (closedByConsumer || finalSettled) return
          settleFallbackOnce(false)
          rejectFinal(error)
        }
      })()
    }
    return committedResultPromise
  }

  const startFallbackAttempt = async (
    match: AffinityRejectionMatch,
    errMessage: string,
  ): Promise<CommittedStream> => {
    if (closedByConsumer) throw makeClosedError()
    fallbackTriggered = true
    opts.onFallbackTriggered?.(match, errMessage)
    if (opts.signal?.aborted || closedByConsumer) {
      settleFallbackOnce(false)
      const abortErr = closedByConsumer ? makeClosedError() : new Error('Request was aborted')
      if (!closedByConsumer) abortErr.name = 'AbortError'
      throw abortErr
    }
    const attempt2Promise = invokeIfOpen(() => opts.startAttempt2())
    const attempt2OrClosed = await raceWithClose(attempt2Promise)
    if (attempt2OrClosed === CLOSED_SENTINEL || closedByConsumer) {
      settleFallbackOnce(false)
      throw makeClosedError()
    }
    const committed: CommittedStream = {
      stream: attempt2OrClosed,
      iter: null,
      buffered: [],
      isFallbackAttempt: true,
      iterExhausted: false,
    }
    committedRef = committed
    return committed
  }

  // Phase 1: single-flight decision between Attempt 1 and Attempt 2, shared by iteration and result().
  const decide = async (): Promise<CommittedStream> => {
    try {
      if (closedByConsumer) throw makeClosedError()

      const attempt1Promise = invokeIfOpen(() => opts.startAttempt1())
      let attempt1Stream: AssistantStreamLike<TEvent, TMessage> | null = null
      let attempt1ThrownError: unknown = null
      try {
        const attempt1OrClosed = await raceWithClose(attempt1Promise)
        if (attempt1OrClosed === CLOSED_SENTINEL || closedByConsumer) throw makeClosedError()
        attempt1Stream = attempt1OrClosed
      } catch (error) {
        if (closedByConsumer) throw makeClosedError()
        attempt1ThrownError = error
      }

      if (closedByConsumer) throw makeClosedError()

      if (attempt1ThrownError !== null) {
        const errMessage =
          attempt1ThrownError instanceof Error ? attempt1ThrownError.message : String(attempt1ThrownError)
        const isAbort =
          Boolean(opts.signal?.aborted) ||
          (attempt1ThrownError instanceof Error &&
            (attempt1ThrownError.name === 'AbortError' || attempt1ThrownError.name === 'TimeoutError'))
        const match = classifyAffinityRejectionError({
          observedHttpStatus: opts.getAttempt1HttpStatus(),
          errorStatus: extractErrorStatus(attempt1ThrownError),
          errorMessage: errMessage,
          aborted: isAbort,
        })
        if (match && !opts.signal?.aborted && !closedByConsumer) {
          return await startFallbackAttempt(match, errMessage)
        }
        throw attempt1ThrownError
      }

      const iter1 = attempt1Stream![Symbol.asyncIterator]()
      activeDecisionIter = iter1
      const buffered: TEvent[] = []
      let pendingStart: TEvent | null = null

      while (true) {
        if (closedByConsumer) {
          closeDecisionIterOnce()
          throw makeClosedError()
        }

        const nextStepPromise = invokeIfOpen(() => iter1.next())
        let step: IteratorResult<TEvent, unknown>
        try {
          const stepOrClosed = await raceWithClose(nextStepPromise)
          if (stepOrClosed === CLOSED_SENTINEL || closedByConsumer) {
            closeDecisionIterOnce()
            throw makeClosedError()
          }
          step = stepOrClosed
        } catch (error) {
          closeDecisionIterOnce()
          if (closedByConsumer) throw makeClosedError()
          const errMessage = error instanceof Error ? error.message : String(error)
          const isAbort =
            Boolean(opts.signal?.aborted) ||
            (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
          const match = classifyAffinityRejectionError({
            observedHttpStatus: opts.getAttempt1HttpStatus(),
            errorStatus: extractErrorStatus(error),
            errorMessage: errMessage,
            aborted: isAbort,
          })
          if (match && !opts.signal?.aborted && !closedByConsumer) {
            return await startFallbackAttempt(match, errMessage)
          }
          throw error
        }

        if (closedByConsumer) {
          closeDecisionIterOnce()
          throw makeClosedError()
        }

        if (step.done) {
          closeDecisionIterOnce()
          if (pendingStart !== null) {
            buffered.push(pendingStart)
            pendingStart = null
          }
          const committed: CommittedStream = {
            stream: attempt1Stream!,
            iter: null,
            buffered,
            isFallbackAttempt: false,
            iterExhausted: true,
          }
          committedRef = committed
          return committed
        }

        const event = step.value
        const eventType = typeof event?.type === 'string' ? event.type : ''

        if (eventType === 'start') {
          if (pendingStart === null && !hasAssistantOutputOrTokens(event.partial)) {
            pendingStart = event
            continue
          }
          if (pendingStart !== null) {
            buffered.push(pendingStart)
            pendingStart = null
          }
          buffered.push(event)
          activeDecisionIter = null
          const committed: CommittedStream = {
            stream: attempt1Stream!,
            iter: iter1,
            buffered,
            isFallbackAttempt: false,
            iterExhausted: false,
          }
          committedRef = committed
          return committed
        }

        if (eventType === 'error') {
          const info = extractStreamErrorMessage(event)
          const match = !info.hasOutput
            ? classifyAffinityRejectionError({
                observedHttpStatus: opts.getAttempt1HttpStatus(),
                errorMessage: info.message,
                aborted: info.aborted || Boolean(opts.signal?.aborted),
              })
            : null
          if (match && !opts.signal?.aborted && !closedByConsumer) {
            pendingStart = null
            closeDecisionIterOnce()
            return await startFallbackAttempt(match, info.message)
          }
          if (pendingStart !== null) {
            buffered.push(pendingStart)
            pendingStart = null
          }
          buffered.push(event)
          closeDecisionIterOnce()
          const committed: CommittedStream = {
            stream: attempt1Stream!,
            iter: null,
            buffered,
            isFallbackAttempt: false,
            iterExhausted: true,
          }
          committedRef = committed
          return committed
        }

        if (pendingStart !== null) {
          buffered.push(pendingStart)
          pendingStart = null
        }
        buffered.push(event)
        const terminal = isTerminalEvent(event)
        if (terminal) {
          closeDecisionIterOnce()
        } else {
          activeDecisionIter = null
        }
        const committed: CommittedStream = {
          stream: attempt1Stream!,
          iter: terminal ? null : iter1,
          buffered,
          isFallbackAttempt: false,
          iterExhausted: terminal,
        }
        committedRef = committed
        return committed
      }
    } catch (error) {
      closeDecisionIterOnce()
      settleFallbackOnce(false)
      rejectFinal(error)
      throw error
    }
  }

  const ensureDecision = (): Promise<CommittedStream> => {
    if (!decisionPromise) {
      if (closedByConsumer) {
        const closed = Promise.reject(makeClosedError())
        closed.catch(() => undefined)
        decisionPromise = closed
        return decisionPromise
      }
      decisionPromise = decide()
      decisionPromise.catch(() => undefined)
    }
    return decisionPromise
  }

  const closeConsumerIterator = async (rejectReason?: unknown): Promise<void> => {
    const alreadyClosed = closedByConsumer
    closedByConsumer = true
    notifyClosed()
    closeDecisionIterOnce()
    if (committedRef) {
      committedRef.buffered.length = 0
      closeCommittedIterOnce(committedRef)
    } else if (decisionPromise && !alreadyClosed) {
      decisionPromise.then(
        (committed) => {
          committed.buffered.length = 0
          closeCommittedIterOnce(committed)
        },
        () => undefined,
      )
    }
    if (!finalSettled) {
      settleFallbackOnce(false)
      rejectFinal(rejectReason ?? makeClosedError())
    }
    // Give synchronously-triggered inner iterator cleanup (e.g. idle async generator finally)
    // a microtask turn without blocking on queued or never-resolving inner return() promises.
    await Promise.resolve()
  }

  return {
    [Symbol.asyncIterator](): AsyncIterator<TEvent> {
      iteratorClaimed = true
      return {
        async next(): Promise<IteratorResult<TEvent, void>> {
          if (closedByConsumer) {
            return { value: undefined as never, done: true }
          }
          let committed: CommittedStream
          try {
            const committedOrClosed = await raceWithClose(ensureDecision())
            if (committedOrClosed === CLOSED_SENTINEL || closedByConsumer) {
              return { value: undefined as never, done: true }
            }
            committed = committedOrClosed
          } catch (error) {
            if (closedByConsumer) {
              return { value: undefined as never, done: true }
            }
            throw error
          }
          if (closedByConsumer) {
            return { value: undefined as never, done: true }
          }

          if (committed.buffered.length > 0) {
            const event = committed.buffered.shift()!
            if (isTerminalEvent(event)) {
              closeCommittedIterOnce(committed)
              void ensureCommittedResult(committed)
            }
            return { value: event, done: false }
          }

          if (committed.iterExhausted) {
            await raceWithClose(ensureCommittedResult(committed))
            return { value: undefined as never, done: true }
          }

          if (closedByConsumer) {
            return { value: undefined as never, done: true }
          }

          if (!committed.iter) {
            committed.iter = committed.stream[Symbol.asyncIterator]()
          }

          const activeIter = committed.iter
          const nextStepPromise = invokeIfOpen(() => activeIter.next())
          let step: IteratorResult<TEvent, unknown>
          try {
            const stepOrClosed = await raceWithClose(nextStepPromise)
            if (stepOrClosed === CLOSED_SENTINEL || closedByConsumer) {
              closeCommittedIterOnce(committed)
              return { value: undefined as never, done: true }
            }
            step = stepOrClosed
          } catch (error) {
            closeCommittedIterOnce(committed)
            if (closedByConsumer) {
              return { value: undefined as never, done: true }
            }
            settleFallbackOnce(false)
            rejectFinal(error)
            throw error
          }

          if (closedByConsumer) {
            return { value: undefined as never, done: true }
          }

          if (step.done) {
            closeCommittedIterOnce(committed)
            await raceWithClose(ensureCommittedResult(committed))
            return { value: undefined as never, done: true }
          }

          const event = step.value
          if (isTerminalEvent(event)) {
            closeCommittedIterOnce(committed)
            void ensureCommittedResult(committed)
          }
          return { value: event, done: false }
        },
        async return(): Promise<IteratorResult<TEvent, void>> {
          await closeConsumerIterator()
          return { value: undefined as never, done: true }
        },
        async throw(err?: unknown): Promise<IteratorResult<TEvent, void>> {
          await closeConsumerIterator(err)
          throw err
        },
      }
    },
    result(): Promise<TMessage> {
      if (!resultRequested) {
        resultRequested = true
        if (!finalSettled && !closedByConsumer) {
          void (async () => {
            try {
              const committedOrClosed = await raceWithClose(ensureDecision())
              if (committedOrClosed === CLOSED_SENTINEL || closedByConsumer || finalSettled) {
                if (!iteratorClaimed && committedRef?.iter) {
                  closeCommittedIterOnce(committedRef)
                }
                return
              }
              await ensureCommittedResult(committedOrClosed)
              if (!iteratorClaimed && committedOrClosed.iter) {
                closeCommittedIterOnce(committedOrClosed)
              }
            } catch (error) {
              if (!iteratorClaimed && committedRef?.iter) {
                closeCommittedIterOnce(committedRef)
              }
              if (!closedByConsumer) {
                settleFallbackOnce(false)
                rejectFinal(error)
              }
            }
          })()
        }
      }
      return finalPromise
    },
  }
}

// ============================================================================
// Persistent Learned Suppression Store (`<agentDir>/affinity-suppression.json`)
// ============================================================================

function sanitizeSuppressionEntry(raw: unknown): AffinitySuppressionEntry | null {
  if (!isRecord(raw)) return null
  const providerId = typeof raw.providerId === 'string' ? raw.providerId.trim() : ''
  const baseUrl = typeof raw.baseUrl === 'string' ? canonicalizeAffinityBaseUrl(raw.baseUrl) : ''
  const api = typeof raw.api === 'string' ? raw.api.trim() : ''
  const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : ''
  const mode = validPromptCacheAffinity(raw.mode)
  const httpStatus = raw.httpStatus === 400 || raw.httpStatus === 422 ? raw.httpStatus : null
  const matchedToken = typeof raw.matchedToken === 'string' ? raw.matchedToken.trim().toLowerCase() : ''
  if (!providerId || !isPromptCacheAffinityApi(api) || !modelId || !mode || mode === 'off' || !httpStatus) {
    return null
  }
  if (!AFFINITY_REJECTION_TOKENS.has(matchedToken)) return null
  const suppressedAt =
    typeof raw.suppressedAt === 'number' && Number.isFinite(raw.suppressedAt) && raw.suppressedAt > 0
      ? Math.floor(raw.suppressedAt)
      : Date.now()
  const lastUsedAt =
    typeof raw.lastUsedAt === 'number' && Number.isFinite(raw.lastUsedAt) && raw.lastUsedAt > 0
      ? Math.floor(raw.lastUsedAt)
      : suppressedAt
  const rawReason = typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : `HTTP ${httpStatus} (${matchedToken})`
  return {
    providerId,
    baseUrl,
    api,
    modelId,
    mode,
    httpStatus,
    matchedToken,
    reason: redact(rawReason).slice(0, 256),
    suppressedAt,
    lastUsedAt,
  }
}

async function readSuppressionFile(filePath: string): Promise<AffinitySuppressionEntry[]> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const cleaned = raw.replace(/^\uFEFF/, '').trim()
    if (!cleaned) return []
    const parsed = JSON.parse(cleaned) as unknown
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      log.warn('ignoring malformed affinity-suppression.json', { filePath })
      return []
    }
    const entries: AffinitySuppressionEntry[] = []
    for (const item of parsed.entries) {
      const sanitized = sanitizeSuppressionEntry(item)
      if (sanitized) entries.push(sanitized)
    }
    return entries
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ENOENT') return []
    log.warn('failed to read affinity-suppression.json; starting with empty suppression set', { filePath, error })
    return []
  }
}

async function writeSuppressionFileAtomic(
  filePath: string,
  entries: readonly AffinitySuppressionEntry[],
): Promise<void> {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  )
  const payload: AffinitySuppressionFile = {
    version: 1,
    entries: [...entries],
  }
  try {
    await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await fs.rename(tmpPath, filePath)
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export interface AffinitySuppressionStore {
  ensureLoaded(): Promise<void>
  lookup(key: AffinitySuppressionKey, mode: AiPromptCacheAffinity): AffinitySuppressionEntry | null
  record(entry: {
    providerId: string
    baseUrl: string
    api: string
    modelId: string
    mode: AiPromptCacheAffinity
    httpStatus: 400 | 422
    matchedToken: string
    reason?: string
  }): Promise<void>
  invalidateForProvider(providerId: string): Promise<boolean>
  reconcileWithSettings(
    ai: AiSettings,
    previousAi?: AiSettings | null,
    builtinContext?: {
      defaultBaseUrls?: ReadonlyMap<string, string>
      modelApis?: ReadonlyMap<string, ReadonlyMap<string, string>>
    },
  ): Promise<boolean>
  list(): AffinitySuppressionEntry[]
  flush(): Promise<void>
}

export function createAffinitySuppressionStore(
  getFilePath: () => string,
  options: { maxEntries?: number; now?: () => number } = {},
): AffinitySuppressionStore {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? MAX_AFFINITY_SUPPRESSION_ENTRIES))
  const now = options.now ?? (() => Date.now())

  let loadedPath: string | null = null
  let loadPromise: Promise<void> | null = null
  const entries = new Map<string, AffinitySuppressionEntry>()
  let writeQueue: Promise<void> = Promise.resolve()

  const pruneToBound = (): void => {
    if (entries.size <= maxEntries) return
    const sorted = [...entries.entries()].sort(([, a], [, b]) => {
      if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt - b.lastUsedAt
      return a.suppressedAt - b.suppressedAt
    })
    const excess = entries.size - maxEntries
    for (let i = 0; i < excess; i++) {
      entries.delete(sorted[i][0])
    }
  }

  const schedulePersist = (targetPath: string): Promise<void> => {
    const snapshot = [...entries.values()].map((item) => ({ ...item }))
    const task = writeQueue.then(
      () => writeSuppressionFileAtomic(targetPath, snapshot),
      () => writeSuppressionFileAtomic(targetPath, snapshot),
    )
    writeQueue = task.catch((error) => {
      log.warn('failed to persist affinity-suppression.json', { filePath: targetPath, error })
    })
    return task.catch(() => undefined)
  }

  const ensureLoaded = async (): Promise<void> => {
    const targetPath = getFilePath()
    if (loadedPath === targetPath && loadPromise) {
      return loadPromise
    }
    loadedPath = targetPath
    const pending = (async () => {
      const diskEntries = await readSuppressionFile(targetPath)
      if (loadedPath !== targetPath) return
      entries.clear()
      for (const entry of diskEntries) {
        entries.set(canonicalAffinitySuppressionKey(entry), entry)
      }
      pruneToBound()
    })()
    loadPromise = pending
    return pending
  }

  return {
    ensureLoaded,

    lookup(key, mode) {
      if (mode === 'off') return null
      const canonicalKey = canonicalAffinitySuppressionKey(key)
      const found = entries.get(canonicalKey)
      if (!found || found.mode !== mode) return null
      found.lastUsedAt = now()
      return { ...found }
    },

    async record(input) {
      const targetPath = getFilePath()
      const mode = validPromptCacheAffinity(input.mode)
      if (!mode || mode === 'off') return
      const token = input.matchedToken.trim().toLowerCase()
      if (!AFFINITY_REJECTION_TOKENS.has(token) || !isPromptCacheAffinityApi(input.api)) return
      const ts = now()
      const entry: AffinitySuppressionEntry = {
        providerId: input.providerId.trim(),
        baseUrl: canonicalizeAffinityBaseUrl(input.baseUrl),
        api: input.api.trim(),
        modelId: input.modelId.trim(),
        mode,
        httpStatus: input.httpStatus,
        matchedToken: token,
        reason: redact((input.reason?.trim() || `HTTP ${input.httpStatus} (${token})`)).slice(0, 256),
        suppressedAt: ts,
        lastUsedAt: ts,
      }
      const canonicalKey = canonicalAffinitySuppressionKey(entry)
      // Update synchronously when already loaded so immediate follow-up requests
      // observe the learned suppression without waiting on disk I/O.
      if (loadedPath === targetPath && loadPromise) {
        entries.set(canonicalKey, entry)
        pruneToBound()
        await loadPromise
        entries.set(canonicalKey, entry)
        pruneToBound()
      } else {
        await ensureLoaded()
        entries.set(canonicalKey, entry)
        pruneToBound()
      }
      await schedulePersist(targetPath)
    },

    async invalidateForProvider(providerId) {
      await ensureLoaded()
      const targetPath = getFilePath()
      const normalized = providerId.trim()
      let changed = false
      for (const [key, entry] of entries.entries()) {
        if (entry.providerId === normalized) {
          entries.delete(key)
          changed = true
        }
      }
      if (changed) {
        await schedulePersist(targetPath)
      }
      return changed
    },

    async reconcileWithSettings(ai, previousAi, builtinContext) {
      await ensureLoaded()
      const targetPath = getFilePath()
      const nextById = new Map(ai.providers.map((p) => [p.id, p]))
      const prevById = new Map((previousAi?.providers ?? []).map((p) => [p.id, p]))
      const invalidatedProviders = new Set<string>()

      for (const [id, next] of nextById) {
        const prev = prevById.get(id)
        if (!prev) continue
        const prevBaseUrl = canonicalizeAffinityBaseUrl(prev.baseUrl)
        const nextBaseUrl = canonicalizeAffinityBaseUrl(next.baseUrl)
        const prevApi = prev.kind === 'custom' ? (prev.api ?? 'openai-completions') : ''
        const nextApi = next.kind === 'custom' ? (next.api ?? 'openai-completions') : ''
        const prevExplicit = prev.promptCacheAffinity ?? ''
        const nextExplicit = next.promptCacheAffinity ?? ''
        const prevEffective = effectivePromptCacheAffinity(prev)
        const nextEffective = effectivePromptCacheAffinity(next)
        if (
          prevBaseUrl !== nextBaseUrl ||
          prevApi !== nextApi ||
          prevExplicit !== nextExplicit ||
          prevEffective !== nextEffective
        ) {
          invalidatedProviders.add(id)
        }
      }

      let changed = false
      for (const [key, entry] of entries.entries()) {
        const provider = nextById.get(entry.providerId)
        if (!provider || invalidatedProviders.has(entry.providerId)) {
          entries.delete(key)
          changed = true
          continue
        }
        const effectiveMode = effectivePromptCacheAffinity(provider)
        if (effectiveMode === 'off' || entry.mode !== effectiveMode) {
          entries.delete(key)
          changed = true
          continue
        }
        if (provider.kind === 'custom') {
          const expectedBaseUrl = canonicalizeAffinityBaseUrl(provider.baseUrl)
          const expectedApi = provider.api ?? 'openai-completions'
          if (entry.baseUrl !== expectedBaseUrl || entry.api !== expectedApi) {
            entries.delete(key)
            changed = true
          }
        } else {
          const overrideBaseUrl = canonicalizeAffinityBaseUrl(provider.baseUrl)
          const defaultBaseUrl = canonicalizeAffinityBaseUrl(builtinContext?.defaultBaseUrls?.get(provider.id))
          const expectedBaseUrl = overrideBaseUrl || defaultBaseUrl
          if (expectedBaseUrl && entry.baseUrl !== expectedBaseUrl) {
            entries.delete(key)
            changed = true
            continue
          }
          const knownApi = builtinContext?.modelApis?.get(provider.id)?.get(entry.modelId)
          if (knownApi && entry.api !== knownApi) {
            entries.delete(key)
            changed = true
          }
        }
      }

      if (changed) {
        await schedulePersist(targetPath)
      }
      return changed
    },

    list() {
      return [...entries.values()].map((item) => ({ ...item }))
    },

    async flush() {
      await writeQueue
    },
  }
}
