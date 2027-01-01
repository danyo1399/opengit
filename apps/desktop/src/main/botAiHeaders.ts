/**
 * Read-only HTTP wire observation and closed-allowlist sanitization for bot
 * AI exchange diagnostics. This module never mutates a request or response.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ModelRuntime } from '@earendil-works/pi-coding-agent'
import {
  BOT_AI_EXCHANGE_MAX_HEADER_VALUE_CHARS,
  BOT_AI_EXCHANGE_MAX_HTTP_ATTEMPTS,
  type BotAiExchangeAffinityDiagnostics,
  type BotAiExchangeAffinityFormat,
  type BotAiExchangeAffinityMode,
  type BotAiExchangeAffinityReason,
  type BotAiExchangeAffinityStatus,
  type BotAiExchangeAttempt,
  type BotAiExchangeHttpAttemptDiagnostics,
  type BotAiExchangeHttpDiagnostics,
} from '../shared/botAiExchanges'
import { redact } from './logFile'
import {
  AFFINITY_HEADER_NAMES,
  AFFINITY_REJECTION_TOKENS,
  createAffinityFallbackStream,
  type AffinityRejectionMatch,
  type AssistantStreamLike,
} from './promptCacheAffinity'

const REQUEST_HEADER_ALLOWLIST: ReadonlySet<string> = new Set([
  'session_id',
  'session-id',
  'x-session-affinity',
  'x-client-request-id',
  'x-session-id',
  'x-request-id',
  'traceparent',
  'tracestate',
  'content-type',
  'accept',
  'user-agent',
  'openai-beta',
  'anthropic-beta',
  'anthropic-version',
])

const RESPONSE_HEADER_ALLOWLIST: ReadonlySet<string> = new Set([
  'x-request-id',
  'request-id',
  'openai-processing-ms',
  'openai-version',
  'x-ratelimit-limit-requests',
  'x-ratelimit-remaining-requests',
  'x-ratelimit-reset-requests',
  'x-ratelimit-limit-tokens',
  'x-ratelimit-remaining-tokens',
  'x-ratelimit-reset-tokens',
  'retry-after',
  'content-type',
  'server',
  'cf-ray',
  'cf-cache-status',
  'x-cache',
  'traceparent',
  'tracestate',
  'session_id',
  'session-id',
  'x-session-affinity',
  'x-client-request-id',
  'x-session-id',
])

const FORBIDDEN_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
])

// Keep the eyJ prefix and three-segment structure, but allow short claims and
// an empty signature (for alg=none). Padding and base64url boundaries are
// explicit so padded tokens do not require a trailing word boundary.
const JWT_RE = /\beyJ[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]*={0,2}(?![A-Za-z0-9_=-])/g
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g

const cacheWarmingExecution = new AsyncLocalStorage<boolean>()

function headerEntries(input: unknown): Array<[unknown, unknown]> | null {
  if (input === null || input === undefined || typeof input !== 'object') return null
  const candidate = input as {
    forEach?: (callback: (value: unknown, name: unknown) => void) => void
    get?: (name: unknown) => unknown
    [Symbol.iterator]?: () => Iterator<unknown>
  }
  if (typeof candidate.forEach === 'function' && typeof candidate.get === 'function') {
    const entries: Array<[unknown, unknown]> = []
    candidate.forEach((value, name) => entries.push([name, value]))
    return entries
  }
  if (typeof candidate[Symbol.iterator] === 'function') {
    const entries: Array<[unknown, unknown]> = []
    for (const entry of input as Iterable<unknown>) {
      if (Array.isArray(entry) && entry.length >= 2) {
        entries.push([entry[0], entry[1]])
      } else if (entry && typeof entry === 'object') {
        const record = entry as Record<string, unknown>
        if ('0' in record && '1' in record) entries.push([record['0'], record['1']])
        else throw new Error('Malformed header entry')
      } else {
        throw new Error('Malformed header entry')
      }
    }
    return entries
  }
  return Object.entries(input as Record<string, unknown>)
}

/** Read request headers without consuming a body or changing fetch inputs. */
export function readRequestHeaders(input: unknown, init?: unknown): unknown {
  try {
    if (init && typeof init === 'object' && 'headers' in init && (init as { headers?: unknown }).headers !== undefined) {
      return (init as { headers?: unknown }).headers
    }
    if (input && typeof input === 'object' && 'headers' in input) {
      return (input as { headers?: unknown }).headers
    }
  } catch {
    // A hostile header getter must not affect the original fetch.
  }
  return undefined
}

function scrubHeaderValue(name: string, input: string): string {
  let value = input.replace(JWT_RE, '[redacted-jwt]').replace(CONTROL_CHARS_RE, ' ')
  if (name === 'tracestate') {
    value = value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map(() => '[redacted]')
      .join(', ')
  }
  value = redact(value).replace(CONTROL_CHARS_RE, ' ')
  return value.slice(0, BOT_AI_EXCHANGE_MAX_HEADER_VALUE_CHARS)
}

/**
 * Closed-allowlist header sanitization. Null means the header set was
 * unavailable or could not be read; {} means it was read successfully but
 * contains no allowlisted values.
 */
export function sanitizeHttpHeaders(input: unknown, kind: 'request' | 'response'): Record<string, string> | null {
  const allowlist = kind === 'request' ? REQUEST_HEADER_ALLOWLIST : RESPONSE_HEADER_ALLOWLIST
  const sanitized: Record<string, string> = {}
  try {
    const entries = headerEntries(input)
    if (entries === null) return null
    for (const [rawName, rawValue] of entries) {
      if (rawValue === null || rawValue === undefined) continue
      const name = String(rawName).trim().toLowerCase()
      if (!allowlist.has(name) || FORBIDDEN_HEADER_NAMES.has(name)) continue
      const raw = Array.isArray(rawValue) ? rawValue.join(', ') : String(rawValue)
      sanitized[name] = scrubHeaderValue(name, raw)
    }
  } catch {
    return null
  }
  return sanitized
}

const VALID_AFFINITY_STATUSES: ReadonlySet<string> = new Set([
  'sent',
  'omitted',
  'disabled',
  'suppressed',
  'fallback_succeeded',
  'fallback_failed',
  'unsupported',
])

const VALID_AFFINITY_MODES: ReadonlySet<string> = new Set(['auto', 'openai', 'openrouter', 'off'])
const VALID_AFFINITY_FORMATS: ReadonlySet<string> = new Set(['openai', 'openai-nosession', 'openrouter'])
const VALID_AFFINITY_REASONS: ReadonlySet<string> = new Set([
  'configured_off',
  'learned_suppression',
  'unsupported_api',
  'no_session',
  'compaction',
  'auto_inactive',
  'rejected_400',
  'rejected_422',
])

/** Strictly sanitize persisted/emitted affinity diagnostics against closed enums and allowlists. */
export function sanitizeAffinityDiagnostics(input: unknown): BotAiExchangeAffinityDiagnostics | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const rec = input as Record<string, unknown>
  const status = typeof rec.status === 'string' && VALID_AFFINITY_STATUSES.has(rec.status)
    ? (rec.status as BotAiExchangeAffinityStatus)
    : null
  const mode = typeof rec.mode === 'string' && VALID_AFFINITY_MODES.has(rec.mode)
    ? (rec.mode as BotAiExchangeAffinityMode)
    : null
  if (!status || !mode) return undefined

  const format = typeof rec.format === 'string' && VALID_AFFINITY_FORMATS.has(rec.format)
    ? (rec.format as BotAiExchangeAffinityFormat)
    : undefined
  const reason = typeof rec.reason === 'string' && VALID_AFFINITY_REASONS.has(rec.reason)
    ? (rec.reason as BotAiExchangeAffinityReason)
    : undefined
  const matchedToken =
    typeof rec.matchedToken === 'string' && AFFINITY_REJECTION_TOKENS.has(rec.matchedToken.trim().toLowerCase())
      ? rec.matchedToken.trim().toLowerCase()
      : undefined
  const rejectedStatus = rec.rejectedStatus === 400 || rec.rejectedStatus === 422 ? rec.rejectedStatus : undefined

  let affinityHeadersSent: string[] | undefined
  if (Array.isArray(rec.affinityHeadersSent)) {
    const seen = new Set<string>()
    const cleaned: string[] = []
    for (const item of rec.affinityHeadersSent) {
      if (typeof item !== 'string') continue
      const lower = item.trim().toLowerCase()
      if (!AFFINITY_HEADER_NAMES.has(lower) || seen.has(lower)) continue
      seen.add(lower)
      cleaned.push(lower)
    }
    affinityHeadersSent = cleaned
  }

  return {
    status,
    mode,
    ...(format ? { format } : {}),
    ...(typeof rec.promptCacheKeySent === 'boolean' ? { promptCacheKeySent: rec.promptCacheKeySent } : {}),
    ...(affinityHeadersSent !== undefined ? { affinityHeadersSent } : {}),
    ...(reason ? { reason } : {}),
    ...(matchedToken ? { matchedToken } : {}),
    ...(rejectedStatus !== undefined ? { rejectedStatus } : {}),
    ...(typeof rec.retriedWithoutAffinity === 'boolean' ? { retriedWithoutAffinity: rec.retriedWithoutAffinity } : {}),
    ...(typeof rec.learnedSuppression === 'boolean' ? { learnedSuppression: rec.learnedSuppression } : {}),
  }
}

/** Validate persisted diagnostics before returning them through lazy detail IPC. */
export function sanitizeHttpDiagnostics(input: unknown): BotAiExchangeHttpDiagnostics | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  try {
    const record = input as Record<string, unknown>
    const rawAttempts = Array.isArray(record.attempts) ? record.attempts.slice(0, BOT_AI_EXCHANGE_MAX_HTTP_ATTEMPTS) : []
    const attempts: BotAiExchangeHttpAttemptDiagnostics[] = rawAttempts.map((value, index) => {
      const attempt = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
      const request = attempt.requestHeaders
      const response = attempt.responseHeaders
      const transport = attempt.transport
      return {
        attempt: typeof attempt.attempt === 'number' && attempt.attempt > 0 ? Math.floor(attempt.attempt) : index + 1,
        requestHeaders: request === null || request === undefined ? null : sanitizeHttpHeaders(request, 'request'),
        responseHeaders: response === null || response === undefined ? null : sanitizeHttpHeaders(response, 'response'),
        ...(transport === 'fetch' || transport === 'onResponse' || transport === 'unavailable' ? { transport } : {}),
      }
    })
    const affinity = sanitizeAffinityDiagnostics(record.affinity)
    return {
      version: 1,
      attempts,
      ...(record.unavailable === true || attempts.length === 0 ? { unavailable: true } : {}),
      ...(affinity ? { affinity } : {}),
    }
  } catch {
    return null
  }
}

export function shouldObserveHttpFetch(api: string | null | undefined, fullCapture: boolean): boolean {
  return fullCapture && api !== 'bedrock-converse-stream'
}

export interface BotAiHttpCaptureTarget {
  httpStatuses: BotAiExchangeAttempt[]
  httpHeaders: BotAiExchangeHttpDiagnostics | null
}

interface FetchAttempt {
  attempt: number
  status: number | null
  responseSeen: boolean
  callbackMatched: boolean
}

function responseStatus(response: unknown): number | null {
  try {
    const status = response && typeof response === 'object' ? (response as { status?: unknown }).status : null
    return typeof status === 'number' && Number.isFinite(status) ? Math.floor(status) : null
  } catch {
    return null
  }
}

function responseHeaders(response: unknown): unknown {
  try {
    return response && typeof response === 'object' ? (response as { headers?: unknown }).headers : undefined
  } catch {
    return undefined
  }
}

/** Correlates actual fetch attempts with provider onResponse callbacks. */
export class BotAiHttpCaptureRecorder {
  readonly fullCapture: boolean
  private readonly target: BotAiHttpCaptureTarget
  private readonly fetchAttempts: FetchAttempt[] = []
  private readonly captureEnabled: () => boolean
  private active = true

  constructor(target: BotAiHttpCaptureTarget, fullCapture: boolean | (() => boolean)) {
    this.target = target
    if (typeof fullCapture === 'boolean') {
      this.fullCapture = fullCapture
      this.captureEnabled = () => fullCapture
    } else {
      try {
        this.fullCapture = fullCapture()
      } catch {
        this.fullCapture = false
      }
      this.captureEnabled = () => {
        try {
          return fullCapture()
        } catch {
          return false
        }
      }
    }
    this.markUnavailable()
  }

  private nextAttempt(): number {
    let next = 1
    for (const item of this.target.httpStatuses) next = Math.max(next, item.attempt + 1)
    for (const item of this.target.httpHeaders?.attempts ?? []) next = Math.max(next, item.attempt + 1)
    return next
  }

  private ensureStatus(attempt: number, status: number | null, at: number): void {
    const existing = this.target.httpStatuses.find((item) => item.attempt === attempt)
    if (existing) {
      if (status !== null) {
        existing.status = status
        existing.at = at
      } else if (existing.status === null) {
        existing.at = at
      }
      return
    }
    if (this.target.httpStatuses.length >= BOT_AI_EXCHANGE_MAX_HTTP_ATTEMPTS) return
    this.target.httpStatuses.push({ attempt, status, at })
  }

  private ensureDiagnostic(attempt: number, transport: 'fetch' | 'onResponse'): BotAiExchangeHttpAttemptDiagnostics | null {
    if (!this.captureEnabled() || !this.active) return null
    if (!this.target.httpHeaders) this.target.httpHeaders = { version: 1, attempts: [], unavailable: true }
    let diagnostic = this.target.httpHeaders.attempts.find((item) => item.attempt === attempt)
    if (!diagnostic) {
      if (this.target.httpHeaders.attempts.length >= BOT_AI_EXCHANGE_MAX_HTTP_ATTEMPTS) return null
      diagnostic = { attempt, requestHeaders: null, responseHeaders: null, transport }
      this.target.httpHeaders.attempts.push(diagnostic)
    }
    diagnostic.transport = diagnostic.transport === 'fetch' ? 'fetch' : transport
    this.target.httpHeaders.unavailable = false
    return diagnostic
  }

  private setRequestHeaders(attempt: number, input: unknown, init?: unknown): void {
    const diagnostic = this.ensureDiagnostic(attempt, 'fetch')
    if (!diagnostic) return
    try {
      diagnostic.requestHeaders = sanitizeHttpHeaders(readRequestHeaders(input, init), 'request')
    } catch {
      diagnostic.requestHeaders = null
    }
  }

  private setResponseHeaders(
    attempt: number,
    response: unknown,
    source: 'fetch' | 'onResponse' = 'onResponse',
  ): void {
    const diagnostic = this.ensureDiagnostic(attempt, source)
    if (!diagnostic) return
    try {
      const rawHeaders = responseHeaders(response)
      const missing = rawHeaders === null || rawHeaders === undefined
      const sanitized = missing ? null : sanitizeHttpHeaders(rawHeaders, 'response')
      const hasExistingHeaders = diagnostic.responseHeaders !== null && diagnostic.responseHeaders !== undefined
      const preserveFetchHeaders =
        source === 'onResponse' &&
        diagnostic.transport === 'fetch' &&
        hasExistingHeaders &&
        (missing || sanitized === null || Object.keys(sanitized).length === 0)
      if (preserveFetchHeaders) return
      diagnostic.responseHeaders = sanitized
    } catch {
      // Do not erase headers already captured from another transport.
      if (diagnostic.responseHeaders === null || diagnostic.responseHeaders === undefined) {
        diagnostic.responseHeaders = null
      }
    }
  }

  private beginFetch(input: unknown, init?: unknown): FetchAttempt {
    const attempt = this.nextAttempt()
    const at = Date.now()
    this.ensureStatus(attempt, null, at)
    this.ensureDiagnostic(attempt, 'fetch')
    this.setRequestHeaders(attempt, input, init)
    const record: FetchAttempt = { attempt, status: null, responseSeen: false, callbackMatched: false }
    this.fetchAttempts.push(record)
    if (this.fetchAttempts.length > BOT_AI_EXCHANGE_MAX_HTTP_ATTEMPTS) this.fetchAttempts.shift()
    return record
  }

  private fetchResponse(record: FetchAttempt, response: unknown): void {
    record.status = responseStatus(response)
    record.responseSeen = true
    this.ensureStatus(record.attempt, record.status, Date.now())
    this.setResponseHeaders(record.attempt, response, 'fetch')
  }

  onResponse(response: unknown): void {
    try {
      const status = responseStatus(response)
      const at = Date.now()
      const match = this.fetchAttempts.find(
        (item) => !item.callbackMatched && item.responseSeen && item.status === status,
      ) ?? this.fetchAttempts.find((item) => !item.callbackMatched && item.responseSeen)
      if (match) {
        match.callbackMatched = true
        match.status = status
        this.ensureStatus(match.attempt, status, at)
        this.setResponseHeaders(match.attempt, response)
        return
      }
      const last = this.fetchAttempts.at(-1)
      if (last?.callbackMatched && last.responseSeen && last.status === status) {
        // Some adapters report the same response twice. Do not add a second status.
        this.setResponseHeaders(last.attempt, response)
        return
      }
      const attempt = this.nextAttempt()
      this.ensureStatus(attempt, status, at)
      this.setResponseHeaders(attempt, response)
    } catch {
      // Capture must never interfere with the provider callback.
    }
  }

  deactivate(): void {
    this.active = false
  }

  setAffinity(affinity: BotAiExchangeAffinityDiagnostics | undefined): void {
    if (!this.captureEnabled() || !this.active) return
    const sanitized = sanitizeAffinityDiagnostics(affinity)
    if (!sanitized) return
    if (!this.target.httpHeaders) {
      this.target.httpHeaders = { version: 1, attempts: [], unavailable: true, affinity: sanitized }
    } else {
      this.target.httpHeaders.affinity = sanitized
    }
  }

  markUnavailable(): void {
    if (!this.captureEnabled() || !this.active) return
    if (!this.target.httpHeaders) {
      this.target.httpHeaders = { version: 1, attempts: [], unavailable: true }
    } else if (this.target.httpHeaders.attempts.length === 0) {
      this.target.httpHeaders.unavailable = true
    }
  }

  wrapFetch(originalFetch: typeof fetch): typeof fetch {
    if (!this.fullCapture) return originalFetch
    const recorder = this
    return function (this: unknown, input: unknown, init?: unknown) {
      let record: FetchAttempt | null = null
      try {
        record = recorder.beginFetch(input, init)
      } catch {
        // Observation is best-effort; the original fetch still runs exactly once.
      }
      let result: ReturnType<typeof fetch>
      try {
        result = Reflect.apply(originalFetch, this, [input, init]) as ReturnType<typeof fetch>
      } catch (error) {
        throw error
      }
      return Promise.resolve(result).then((response) => {
        if (record) {
          try {
            recorder.fetchResponse(record, response)
          } catch {
            // Observation is best-effort.
          }
        }
        return response
      })
    } as typeof fetch
  }

  wrapOnResponse(): (response: any, ...args: any[]) => any
  wrapOnResponse<T extends (response: any, ...args: any[]) => any>(original: T): T
  wrapOnResponse<T extends (response: any, ...args: any[]) => any>(original: T | undefined): T | ((response: any, ...args: any[]) => any)
  wrapOnResponse<T extends (response: any, ...args: any[]) => any>(original?: T): T | ((response: any, ...args: any[]) => any) {
    const recorder = this
    return function (this: unknown, response: unknown, ...args: unknown[]) {
      recorder.onResponse(response)
      return original ? Reflect.apply(original, this, [response, ...args]) : undefined
    } as T | ((response: any, ...args: any[]) => any)
  }
}

export type SessionStreamOptions = Parameters<ModelRuntime['streamSimple']>[2]
export type SessionModel = Parameters<ModelRuntime['streamSimple']>[0]
export type SessionContext = Parameters<ModelRuntime['streamSimple']>[1]

/** True while the SDK CacheWarmer is executing asynchronous provider hooks. */
export function isCacheWarmingExecution(): boolean {
  return cacheWarmingExecution.getStore() === true
}

function isCacheWarmingRequest(options: SessionStreamOptions | undefined): boolean {
  const candidate = options as { disableContinuation?: unknown; maxTokens?: unknown } | undefined
  // CacheWarmer adds these markers after capturing the original request options.
  return candidate?.disableContinuation === true && candidate.maxTokens === 1
}

export interface SessionAffinityFallbackHooks {
  prepareRetry: (
    model: SessionModel,
    options: SessionStreamOptions,
  ) => { model: SessionModel; options: SessionStreamOptions }
  getAttempt1HttpStatus: () => number | null
  onFallbackTriggered?: (match: AffinityRejectionMatch, errorMessage: string) => void
  onFallbackSettled?: (succeeded: boolean) => void
}

export interface SessionRequestCapture {
  model?: SessionModel
  options?: SessionStreamOptions
  fallback?: SessionAffinityFallbackHooks
  onResult?: (message: unknown) => void
  onError?: (error: unknown) => void
}

export interface CreateSessionModelRuntimeOptions {
  transformRequest?: (model: SessionModel, context: SessionContext, options: SessionStreamOptions) => SessionRequestCapture | undefined
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return Boolean(value && typeof (value as Promise<T>).then === 'function')
}

/**
 * Create a per-session runtime Proxy. Calls are bound to the original runtime,
 * so virtual-model streamSimple recursion cannot wrap the same request twice.
 */
export function createSessionModelRuntime(
  runtime: ModelRuntime,
  configuration: CreateSessionModelRuntimeOptions = {},
): ModelRuntime {
  const notify = (callback: ((value: unknown) => void) | undefined, value: unknown): void => {
    if (!callback) return
    try {
      callback(value)
    } catch {
      // Capture callbacks must never alter inference.
    }
  }

  const transform = (model: SessionModel, context: SessionContext, options: SessionStreamOptions): SessionRequestCapture | undefined => {
    if (isCacheWarmingRequest(options) || isCacheWarmingExecution()) return undefined
    try {
      return configuration.transformRequest?.(model, context, options)
    } catch {
      return undefined
    }
  }

  const streamSimple: ModelRuntime['streamSimple'] = (model, context, options) => {
    if (isCacheWarmingRequest(options)) {
      // The SDK CacheWarmer shares this runtime. Keep its options and provider
      // hooks untouched, but mark the asynchronous execution for trace exclusion.
      return cacheWarmingExecution.run(true, () => runtime.streamSimple(model, context, options))
    }
    const capture = transform(model, context, options)
    const nextModel = capture?.model ?? model
    const nextOptions = capture?.options ?? options
    if (capture?.fallback) {
      const fallback = capture.fallback
      return createAffinityFallbackStream({
        signal: nextOptions?.signal,
        startAttempt1: () =>
          runtime.streamSimple(nextModel, context, nextOptions) as unknown as AssistantStreamLike | Promise<AssistantStreamLike>,
        startAttempt2: () => {
          const retry = fallback.prepareRetry(model, options)
          return runtime.streamSimple(retry.model, context, retry.options) as unknown as AssistantStreamLike | Promise<AssistantStreamLike>
        },
        getAttempt1HttpStatus: fallback.getAttempt1HttpStatus,
        onFallbackTriggered: fallback.onFallbackTriggered,
        onFallbackSettled: fallback.onFallbackSettled,
        onComplete: capture.onResult ? (message) => notify(capture.onResult, message) : undefined,
        onError: capture.onError ? (error) => notify(capture.onError, error) : undefined,
      }) as unknown as ReturnType<ModelRuntime['streamSimple']>
    }
    let result: ReturnType<ModelRuntime['streamSimple']>
    try {
      // Bind to the target, not the Proxy, to guard recursive streamSimple calls.
      result = runtime.streamSimple(nextModel, context, nextOptions)
    } catch (error) {
      notify(capture?.onError, error)
      throw error
    }
    if (!capture?.onResult && !capture?.onError) return result
    const observe = (stream: Awaited<ReturnType<ModelRuntime['streamSimple']>>) => {
      try {
        void stream.result().then(
          (message) => notify(capture.onResult, message),
          (error) => notify(capture.onError, error),
        )
      } catch {
        // Observation is best-effort.
      }
      return stream
    }
    if (isPromiseLike(result)) {
      return result.then(observe, (error) => {
        notify(capture.onError, error)
        throw error
      }) as unknown as ReturnType<ModelRuntime['streamSimple']>
    }
    return observe(result as Awaited<ReturnType<ModelRuntime['streamSimple']>>)
  }

  const completeSimple: ModelRuntime['completeSimple'] = (model, context, options) => {
    if (isCacheWarmingRequest(options)) {
      return cacheWarmingExecution.run(true, () => runtime.completeSimple(model, context, options))
    }
    const capture = transform(model, context, options)
    const nextModel = capture?.model ?? model
    const nextOptions = capture?.options ?? options
    if (capture?.fallback) {
      const fallback = capture.fallback
      const fallbackStream = createAffinityFallbackStream({
        signal: nextOptions?.signal,
        startAttempt1: () =>
          runtime.streamSimple(nextModel, context, nextOptions) as unknown as AssistantStreamLike | Promise<AssistantStreamLike>,
        startAttempt2: () => {
          const retry = fallback.prepareRetry(model, options)
          return runtime.streamSimple(retry.model, context, retry.options) as unknown as AssistantStreamLike | Promise<AssistantStreamLike>
        },
        getAttempt1HttpStatus: fallback.getAttempt1HttpStatus,
        onFallbackTriggered: fallback.onFallbackTriggered,
        onFallbackSettled: fallback.onFallbackSettled,
        onComplete: capture.onResult ? (message) => notify(capture.onResult, message) : undefined,
        onError: capture.onError ? (error) => notify(capture.onError, error) : undefined,
      })
      return fallbackStream.result() as ReturnType<ModelRuntime['completeSimple']>
    }
    let result: ReturnType<ModelRuntime['completeSimple']>
    try {
      result = runtime.completeSimple(nextModel, context, nextOptions)
    } catch (error) {
      notify(capture?.onError, error)
      throw error
    }
    if (!capture?.onResult && !capture?.onError) return result
    return result.then(
      (message) => {
        notify(capture.onResult, message)
        return message
      },
      (error) => {
        notify(capture.onError, error)
        throw error
      },
    )
  }

  return new Proxy(runtime, {
    get(target, property) {
      if (property === 'streamSimple') return streamSimple
      if (property === 'completeSimple') return completeSimple
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
