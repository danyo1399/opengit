/**
 * Reusable, profile-scoped, in-memory main-process keyed lock service.
 *
 * Provides exclusive async mutual exclusion per exact string key with:
 * - Strict FIFO fairness and synchronous handoff on release (no barging),
 * - Non-reentrant, handle-scoped ownership with idempotent release,
 * - Cancellable waiting via `AbortSignal` and `timeoutMs` with deterministic
 *   race resolution against handoff and complete listener/timer cleanup,
 * - Automatic per-key state disposal when idle (zero memory leaks),
 * - Safe `dispose()` teardown for profile shutdown,
 * - Read-only bounded diagnostics, injectable clock/timers, and defensive
 *   lifecycle hooks.
 *
 * Scope boundary:
 * - In-process coordination only (NOT cross-process, distributed, or durable).
 * - Does not replace Electron's single-instance profile lock, SQLite
 *   transactions/unique partial indexes, or durable jobs/queues `mutexKey`.
 * - Self-contained foundation module with zero Electron, renderer, IPC,
 *   Remote Web, or feature-module dependencies.
 */

/** Node/V8 `setTimeout` maximum delay (signed 32-bit integer ms, ~24.8 days). */
export const MAX_LOCK_TIMER_DELAY_MS = 2_147_483_647

/** Maximum length retained for an optional diagnostics label. */
export const MAX_LOCK_LABEL_LENGTH = 120

const LOCK_NAMESPACE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/

export type LockErrorCode = 'LOCK_ABORTED' | 'LOCK_TIMEOUT' | 'LOCK_CLOSED' | 'LOCK_VALIDATION'

/** Base error class for structured lock service errors. */
export class LockError extends Error {
  override readonly name: string = 'LockError'
  readonly code: LockErrorCode
  readonly key?: string

  constructor(code: LockErrorCode, message: string, options?: { key?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.code = code
    if (options?.key !== undefined) {
      this.key = options.key
    }
  }
}

/** Rejected when a lock acquisition is cancelled via its `AbortSignal` before being granted. */
export class LockAbortedError extends LockError {
  override readonly name = 'LockAbortedError'
  override readonly code = 'LOCK_ABORTED' as const
  override readonly key: string
  readonly reason?: unknown

  constructor(key: string, reason?: unknown) {
    const detail =
      reason instanceof Error && reason.message
        ? `: ${reason.message}`
        : typeof reason === 'string' && reason.trim().length > 0
          ? `: ${reason.trim()}`
          : ''
    super('LOCK_ABORTED', `Lock acquisition aborted for key "${key}"${detail}.`, {
      key,
      ...(reason !== undefined ? { cause: reason } : {}),
    })
    this.key = key
    if (reason !== undefined) {
      this.reason = reason
    }
  }
}

/** Rejected when a lock acquisition exceeds `timeoutMs` while waiting in the queue. */
export class LockTimeoutError extends LockError {
  override readonly name = 'LockTimeoutError'
  override readonly code = 'LOCK_TIMEOUT' as const
  override readonly key: string
  readonly timeoutMs: number

  constructor(key: string, timeoutMs: number) {
    super('LOCK_TIMEOUT', `Timed out after ${timeoutMs}ms waiting for lock "${key}".`, { key })
    this.key = key
    this.timeoutMs = timeoutMs
  }
}

/** Rejected or thrown when acquiring a lock from a disposed `LockService`. */
export class LockClosedError extends LockError {
  override readonly name = 'LockClosedError'
  override readonly code = 'LOCK_CLOSED' as const

  constructor(key?: string) {
    super(
      'LOCK_CLOSED',
      key !== undefined
        ? `Lock service is closed; cannot acquire lock "${key}".`
        : 'Lock service is closed.',
      key !== undefined ? { key } : undefined,
    )
  }
}

/** Rejected or thrown when lock keys, options, or callback arguments are invalid. */
export class LockValidationError extends LockError {
  override readonly name = 'LockValidationError'
  override readonly code = 'LOCK_VALIDATION' as const

  constructor(message: string, key?: string) {
    super('LOCK_VALIDATION', message, key !== undefined ? { key } : undefined)
  }
}

export interface LockAcquireOptions {
  /** Optional `AbortSignal` governing acquisition waiting only (does not steal an active lock). */
  signal?: AbortSignal
  /** Optional wait timeout in milliseconds (`>= 0`, finite). Governs waiting only. */
  timeoutMs?: number
  /** Optional short non-sensitive diagnostics label describing the caller or operation. */
  label?: string
}

export interface TryAcquireOptions {
  /** Optional short non-sensitive diagnostics label describing the caller or operation. */
  label?: string
}

export interface LockHandle {
  readonly key: string
  readonly acquiredAt: number
  readonly label?: string
  /** True while this handle currently owns the lock (false after `release()` or service `dispose()`). */
  readonly active: boolean
  /**
   * Idempotently release this lock handle.
   * Hands ownership synchronously to the next eligible FIFO waiter (preventing barging)
   * and can never release another holder's lock.
   */
  release(): void
}

export interface LockDiagnosticsFilter {
  /**
   * Optional namespace filter. Matches keys equal to `namespace`,
   * starting with `${namespace}:` (parts produced by `lockKey`), or
   * starting with `${namespace}.` (dot-delimited sub-namespaces).
   */
  namespace?: string
}

export interface LockKeyDiagnostics {
  readonly key: string
  readonly held: boolean
  readonly label?: string
  readonly heldSince: number | null
  readonly heldDurationMs: number | null
  readonly waitingCount: number
  readonly oldestWaitSince: number | null
  readonly oldestWaitAgeMs: number | null
}

export interface LockServiceCounters {
  readonly acquires: number
  readonly tryAcquires: number
  readonly tryAcquireMisses: number
  readonly releases: number
  readonly waits: number
  readonly timeouts: number
  readonly aborts: number
  readonly closedRejections: number
}

export interface LockServiceDiagnostics {
  readonly disposed: boolean
  readonly capturedAt: number
  readonly activeKeyCount: number
  readonly totalWaiting: number
  readonly keys: readonly LockKeyDiagnostics[]
  readonly counters: Readonly<LockServiceCounters>
}

export interface LockTimerHandle {
  unref?: () => void
}

export interface LockTimers {
  setTimeout(fn: () => void, delayMs: number): LockTimerHandle
  clearTimeout(handle: LockTimerHandle): void
}

export type LockLogLevel = 'debug' | 'warn' | 'error'

export type LockServiceEvent =
  | {
      type: 'acquire'
      key: string
      label?: string
      at: number
      waitedMs: number
      via: 'acquire' | 'tryAcquire'
    }
  | {
      type: 'wait'
      key: string
      label?: string
      at: number
      queueDepth: number
    }
  | {
      type: 'release'
      key: string
      label?: string
      at: number
      heldMs: number
      handedOff: boolean
    }
  | {
      type: 'timeout'
      key: string
      label?: string
      at: number
      waitedMs: number
      timeoutMs: number
    }
  | {
      type: 'abort'
      key: string
      label?: string
      at: number
      waitedMs: number
    }
  | {
      type: 'dispose'
      at: number
      rejectedWaiters: number
    }

export interface CreateLockServiceOptions {
  /** Injectable clock returning epoch ms (defaults to `Date.now`). */
  now?: () => number
  /** Injectable timer implementation for wait timeouts (defaults to global `setTimeout`/`clearTimeout`). */
  timers?: LockTimers
  /** Optional structured event hook for diagnostics/telemetry. Errors thrown by hooks are isolated. */
  onEvent?: (event: LockServiceEvent) => void
  /** Optional structured logger hook. Errors thrown by the logger are isolated. */
  onLog?: (level: LockLogLevel, message: string, context?: Record<string, unknown>) => void
}

export interface LockService {
  /**
   * Acquire the exclusive lock for `key`, run `fn` (sync or async), always release in `finally`,
   * and return `fn`'s result or propagate its exact error/rejection.
   *
   * Ownership is non-reentrant: do not acquire the same key nested inside `fn`.
   */
  withLock<T>(key: string, fn: () => T | Promise<T>, options?: LockAcquireOptions): Promise<T>
  /**
   * Acquire the exclusive lock for `key` and resolve to a handle with an idempotent `release()`.
   * Ownership is non-reentrant and served strictly FIFO with synchronous handoff.
   */
  acquire(key: string, options?: LockAcquireOptions): Promise<LockHandle>
  /**
   * Synchronously acquire `key` and return a handle if currently free, or `null` if held.
   * Never queues. Throws `LockClosedError` if the service is disposed and `LockValidationError`
   * if `key` or `options` are invalid.
   */
  tryAcquire(key: string, options?: TryAcquireOptions): LockHandle | null
  /** Return read-only bounded diagnostics for currently active locks and cumulative counters. */
  getDiagnostics(filter?: LockDiagnosticsFilter): LockServiceDiagnostics
  /** Whether this lock service has been disposed. */
  isDisposed(): boolean
  /**
   * Close the service for new acquisitions, reject all queued waiters with `LockClosedError`,
   * clean up all wait timers/listeners, and clear internal collections.
   * Subsequent releases of already-released or in-flight handles safely no-op.
   */
  dispose(): void
}

function defaultTimers(): LockTimers {
  return {
    setTimeout: (fn, delayMs) => setTimeout(fn, delayMs),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  }
}

function encodeLockKeyPart(value: string): string {
  try {
    return encodeURIComponent(value)
  } catch {
    // Handle strings containing lone UTF-16 surrogates without throwing URIError.
    let out = ''
    for (let i = 0; i < value.length; i++) {
      const ch = value[i]
      const code = value.charCodeAt(i)
      if (code >= 0xd800 && code <= 0xdfff) {
        out += `%u${code.toString(16).toUpperCase().padStart(4, '0')}`
      } else {
        out += encodeURIComponent(ch)
      }
    }
    return out
  }
}

/**
 * Construct a collision-free canonical lock key from a namespace and optional key parts.
 *
 * Parts are percent-encoded before joining with `:` so parts containing `:` or `%`
 * never collide with multi-part keys:
 * - `lockKey('bots.create')` -> `'bots.create'`
 * - `lockKey('bot.agents-md', 'bot-123')` -> `'bot.agents-md:bot-123'`
 * - `lockKey('skill-source.scan', 'a:b')` -> `'skill-source.scan:a%3Ab'`
 * - `lockKey('skill-source.scan', 'a', 'b')` -> `'skill-source.scan:a:b'`
 */
export function lockKey(namespace: string, ...parts: ReadonlyArray<string | number>): string {
  if (typeof namespace !== 'string' || !LOCK_NAMESPACE_RE.test(namespace)) {
    throw new LockValidationError(
      'Lock namespace must be a non-empty string starting with an alphanumeric character and containing only letters, digits, ".", "_", "-", or "/".',
    )
  }
  if (parts.length === 0) return namespace

  const encodedParts: string[] = new Array(parts.length)
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (typeof part === 'string') {
      encodedParts[i] = encodeLockKeyPart(part)
    } else if (typeof part === 'number') {
      if (!Number.isFinite(part)) {
        throw new LockValidationError(`Lock key part at index ${i} must be a finite number.`)
      }
      encodedParts[i] = encodeLockKeyPart(String(part))
    } else {
      throw new LockValidationError(`Lock key part at index ${i} must be a string or finite number.`)
    }
  }
  return `${namespace}:${encodedParts.join(':')}`
}

/**
 * Check whether a lock key belongs to `namespace` (exact match, `:` part boundary,
 * or `.` sub-namespace boundary).
 */
export function matchesLockNamespace(key: string, namespace: string): boolean {
  if (key === namespace) return true
  if (key.startsWith(`${namespace}:`)) return true
  if (key.startsWith(`${namespace}.`)) return true
  return false
}

function validateKey(key: unknown): string {
  if (typeof key !== 'string' || key.trim().length === 0) {
    throw new LockValidationError('Lock key must be a non-empty string.')
  }
  return key
}

function normalizeLabel(label: unknown): string | undefined {
  if (label === undefined) return undefined
  if (typeof label !== 'string') {
    throw new LockValidationError('Lock option "label" must be a string when provided.')
  }
  const normalized = label.replace(/[\r\n\t]+/g, ' ').trim()
  if (normalized.length === 0) return undefined
  return normalized.length > MAX_LOCK_LABEL_LENGTH
    ? normalized.slice(0, MAX_LOCK_LABEL_LENGTH)
    : normalized
}

function validateOptionsObject(options: unknown): Record<string, unknown> | undefined {
  if (options === undefined) return undefined
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new LockValidationError('Lock options must be an object when provided.')
  }
  return options as Record<string, unknown>
}

function validateAcquireOptions(options: LockAcquireOptions | undefined): {
  signal?: AbortSignal
  timeoutMs?: number
  label?: string
} {
  const obj = validateOptionsObject(options)
  if (!obj) return {}

  const signal = obj.signal as AbortSignal | undefined
  if (signal !== undefined) {
    if (
      typeof signal !== 'object' ||
      signal === null ||
      typeof signal.aborted !== 'boolean' ||
      typeof signal.addEventListener !== 'function' ||
      typeof signal.removeEventListener !== 'function'
    ) {
      throw new LockValidationError('Lock option "signal" must be a valid AbortSignal.')
    }
  }

  const timeoutMs = obj.timeoutMs
  if (timeoutMs !== undefined) {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new LockValidationError('Lock option "timeoutMs" must be a finite number >= 0.')
    }
  }

  const label = normalizeLabel(obj.label)
  return {
    ...(signal !== undefined ? { signal } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(label !== undefined ? { label } : {}),
  }
}

function validateTryAcquireOptions(options: TryAcquireOptions | undefined): { label?: string } {
  const obj = validateOptionsObject(options)
  if (!obj) return {}
  const label = normalizeLabel(obj.label)
  return label !== undefined ? { label } : {}
}

function validateDiagnosticsFilter(filter: LockDiagnosticsFilter | undefined): string | undefined {
  if (filter === undefined) return undefined
  if (typeof filter !== 'object' || filter === null || Array.isArray(filter)) {
    throw new LockValidationError('Lock diagnostics filter must be an object when provided.')
  }
  if (filter.namespace === undefined) return undefined
  if (typeof filter.namespace !== 'string') {
    throw new LockValidationError('Lock diagnostics filter "namespace" must be a string.')
  }
  const trimmed = filter.namespace.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

interface HolderState {
  readonly id: number
  readonly key: string
  readonly label?: string
  readonly acquiredAt: number
  released: boolean
}

interface WaiterNode {
  readonly id: number
  readonly key: string
  readonly label?: string
  readonly enqueuedAt: number
  readonly signal?: AbortSignal
  state: 'waiting' | 'granted' | 'settled'
  resolve: (handle: LockHandle) => void
  reject: (error: Error) => void
  cleanup: () => void
  prev: WaiterNode | null
  next: WaiterNode | null
}

interface KeyState {
  holder: HolderState | null
  head: WaiterNode | null
  tail: WaiterNode | null
  waiterCount: number
}

function enqueueWaiter(state: KeyState, node: WaiterNode): void {
  node.prev = state.tail
  node.next = null
  if (state.tail) {
    state.tail.next = node
  } else {
    state.head = node
  }
  state.tail = node
  state.waiterCount++
}

function dequeueWaiter(state: KeyState): WaiterNode | null {
  const node = state.head
  if (!node) return null
  state.head = node.next
  if (state.head) {
    state.head.prev = null
  } else {
    state.tail = null
  }
  node.prev = null
  node.next = null
  state.waiterCount--
  return node
}

function removeWaiter(state: KeyState, node: WaiterNode): void {
  if (node.prev) {
    node.prev.next = node.next
  } else if (state.head === node) {
    state.head = node.next
  } else {
    // Already detached from this queue.
    return
  }
  if (node.next) {
    node.next.prev = node.prev
  } else if (state.tail === node) {
    state.tail = node.prev
  }
  node.prev = null
  node.next = null
  state.waiterCount--
}

/**
 * Create a new isolated in-memory keyed lock service instance.
 * Construct one per active profile in `startApi()` and dispose it on teardown.
 */
export function createLockService(options: CreateLockServiceOptions = {}): LockService {
  const optionsObj = validateOptionsObject(options)
  if (optionsObj?.now !== undefined && typeof optionsObj.now !== 'function') {
    throw new LockValidationError('Lock service option "now" must be a function.')
  }
  if (optionsObj?.timers !== undefined) {
    const t = optionsObj.timers as Partial<LockTimers>
    if (typeof t !== 'object' || t === null || typeof t.setTimeout !== 'function' || typeof t.clearTimeout !== 'function') {
      throw new LockValidationError('Lock service option "timers" must provide setTimeout and clearTimeout functions.')
    }
  }
  if (optionsObj?.onEvent !== undefined && typeof optionsObj.onEvent !== 'function') {
    throw new LockValidationError('Lock service option "onEvent" must be a function.')
  }
  if (optionsObj?.onLog !== undefined && typeof optionsObj.onLog !== 'function') {
    throw new LockValidationError('Lock service option "onLog" must be a function.')
  }

  const now = options.now ?? (() => Date.now())
  const timers = options.timers ?? defaultTimers()
  const onEvent = options.onEvent
  const onLog = options.onLog

  const keys = new Map<string, KeyState>()
  let disposed = false
  let nextId = 1

  const counters = {
    acquires: 0,
    tryAcquires: 0,
    tryAcquireMisses: 0,
    releases: 0,
    waits: 0,
    timeouts: 0,
    aborts: 0,
    closedRejections: 0,
  }

  function safeLog(level: LockLogLevel, message: string, context?: Record<string, unknown>): void {
    if (!onLog) return
    try {
      onLog(level, message, context)
    } catch {
      // Never let a throwing logger corrupt lock state or break handoff.
    }
  }

  function emitEvent(event: LockServiceEvent): void {
    if (!onEvent) return
    try {
      onEvent(event)
    } catch (error) {
      safeLog('warn', 'lock service event hook threw', {
        eventType: event.type,
        ...('key' in event ? { key: event.key } : {}),
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  function cleanupKeyIfIdle(key: string, state: KeyState): void {
    if (state.holder === null && state.waiterCount === 0) {
      keys.delete(key)
    }
  }

  function createHandle(holder: HolderState): LockHandle {
    const handle: LockHandle = {
      key: holder.key,
      acquiredAt: holder.acquiredAt,
      ...(holder.label !== undefined ? { label: holder.label } : {}),
      get active(): boolean {
        return !holder.released && !disposed
      },
      release(): void {
        releaseHolder(holder)
      },
    }
    return handle
  }

  function releaseHolder(holder: HolderState): void {
    if (holder.released) return
    holder.released = true

    if (disposed) {
      // Service is already closed; releasing an in-flight handle safely no-ops.
      return
    }

    const state = keys.get(holder.key)
    if (!state || state.holder !== holder) {
      return
    }

    const releasedAt = now()
    const heldMs = Math.max(0, releasedAt - holder.acquiredAt)
    counters.releases++

    const skippedAborted: Array<{ waiter: WaiterNode; waitedMs: number; reason: unknown }> = []
    let grantedWaiter: WaiterNode | null = null
    let nextHolder: HolderState | null = null
    let nextHandle: LockHandle | null = null
    let nextWaitedMs = 0

    // Synchronously select and grant ownership to the first eligible FIFO waiter
    // BEFORE returning or invoking any external hooks, preventing any barging.
    while (state.head !== null) {
      const candidate = dequeueWaiter(state)
      if (!candidate) break
      if (candidate.state !== 'waiting') continue

      if (candidate.signal?.aborted) {
        candidate.state = 'settled'
        candidate.cleanup()
        counters.aborts++
        skippedAborted.push({
          waiter: candidate,
          waitedMs: Math.max(0, releasedAt - candidate.enqueuedAt),
          reason: candidate.signal.reason,
        })
        continue
      }

      candidate.state = 'granted'
      candidate.cleanup()
      nextHolder = {
        id: nextId++,
        key: holder.key,
        ...(candidate.label !== undefined ? { label: candidate.label } : {}),
        acquiredAt: releasedAt,
        released: false,
      }
      state.holder = nextHolder
      counters.acquires++
      nextHandle = createHandle(nextHolder)
      nextWaitedMs = Math.max(0, releasedAt - candidate.enqueuedAt)
      grantedWaiter = candidate
      break
    }

    if (!grantedWaiter) {
      state.holder = null
      cleanupKeyIfIdle(holder.key, state)
    }

    // Settle waiter promises (microtask continuations only) after internal state is finalized.
    for (const skipped of skippedAborted) {
      skipped.waiter.reject(new LockAbortedError(holder.key, skipped.reason))
    }
    if (grantedWaiter && nextHandle) {
      grantedWaiter.resolve(nextHandle)
    }

    // Emit hooks strictly after state transitions and promise settlements.
    emitEvent({
      type: 'release',
      key: holder.key,
      ...(holder.label !== undefined ? { label: holder.label } : {}),
      at: releasedAt,
      heldMs,
      handedOff: grantedWaiter !== null,
    })
    for (const skipped of skippedAborted) {
      emitEvent({
        type: 'abort',
        key: holder.key,
        ...(skipped.waiter.label !== undefined ? { label: skipped.waiter.label } : {}),
        at: releasedAt,
        waitedMs: skipped.waitedMs,
      })
    }
    if (grantedWaiter && nextHolder) {
      emitEvent({
        type: 'acquire',
        key: holder.key,
        ...(nextHolder.label !== undefined ? { label: nextHolder.label } : {}),
        at: releasedAt,
        waitedMs: nextWaitedMs,
        via: 'acquire',
      })
    }
  }

  function tryAcquire(key: string, tryOptions?: TryAcquireOptions): LockHandle | null {
    const validKey = validateKey(key)
    const { label } = validateTryAcquireOptions(tryOptions)

    if (disposed) {
      counters.closedRejections++
      throw new LockClosedError(validKey)
    }

    const existing = keys.get(validKey)
    if (existing && existing.holder !== null) {
      counters.tryAcquireMisses++
      return null
    }

    const acquiredAt = now()
    const holder: HolderState = {
      id: nextId++,
      key: validKey,
      ...(label !== undefined ? { label } : {}),
      acquiredAt,
      released: false,
    }
    keys.set(validKey, {
      holder,
      head: null,
      tail: null,
      waiterCount: 0,
    })
    counters.acquires++
    counters.tryAcquires++
    const handle = createHandle(holder)

    emitEvent({
      type: 'acquire',
      key: validKey,
      ...(label !== undefined ? { label } : {}),
      at: acquiredAt,
      waitedMs: 0,
      via: 'tryAcquire',
    })
    return handle
  }

  function acquire(key: string, acquireOptions?: LockAcquireOptions): Promise<LockHandle> {
    let validKey: string
    let validated: { signal?: AbortSignal; timeoutMs?: number; label?: string }
    try {
      validKey = validateKey(key)
      validated = validateAcquireOptions(acquireOptions)
    } catch (error) {
      return Promise.reject(error)
    }

    const { signal, timeoutMs, label } = validated

    if (disposed) {
      counters.closedRejections++
      return Promise.reject(new LockClosedError(validKey))
    }

    // Already-aborted signals reject immediately without queueing or holding state,
    // even when the lock is currently free.
    if (signal?.aborted) {
      const at = now()
      counters.aborts++
      emitEvent({
        type: 'abort',
        key: validKey,
        ...(label !== undefined ? { label } : {}),
        at,
        waitedMs: 0,
      })
      return Promise.reject(new LockAbortedError(validKey, signal.reason))
    }

    let state = keys.get(validKey)
    if (!state || state.holder === null) {
      const acquiredAt = now()
      const holder: HolderState = {
        id: nextId++,
        key: validKey,
        ...(label !== undefined ? { label } : {}),
        acquiredAt,
        released: false,
      }
      keys.set(validKey, {
        holder,
        head: null,
        tail: null,
        waiterCount: 0,
      })
      counters.acquires++
      const handle = createHandle(holder)
      emitEvent({
        type: 'acquire',
        key: validKey,
        ...(label !== undefined ? { label } : {}),
        at: acquiredAt,
        waitedMs: 0,
        via: 'acquire',
      })
      return Promise.resolve(handle)
    }

    // Lock is currently held. A 0ms timeout expires immediately without queueing.
    if (timeoutMs === 0) {
      const at = now()
      counters.timeouts++
      safeLog('warn', 'lock acquisition timed out immediately (timeoutMs=0)', {
        key: validKey,
        ...(label !== undefined ? { label } : {}),
        timeoutMs: 0,
      })
      emitEvent({
        type: 'timeout',
        key: validKey,
        ...(label !== undefined ? { label } : {}),
        at,
        waitedMs: 0,
        timeoutMs: 0,
      })
      return Promise.reject(new LockTimeoutError(validKey, 0))
    }

    const enqueuedAt = now()

    return new Promise<LockHandle>((resolve, reject) => {
      let timeoutHandle: LockTimerHandle | null = null
      let abortListenerAttached = false

      const waiter: WaiterNode = {
        id: nextId++,
        key: validKey,
        ...(label !== undefined ? { label } : {}),
        enqueuedAt,
        ...(signal !== undefined ? { signal } : {}),
        state: 'waiting',
        resolve,
        reject,
        cleanup: () => {
          if (timeoutHandle !== null) {
            timers.clearTimeout(timeoutHandle)
            timeoutHandle = null
          }
          if (signal && abortListenerAttached) {
            signal.removeEventListener('abort', onAbort)
            abortListenerAttached = false
          }
        },
        prev: null,
        next: null,
      }

      const onAbort = (): void => {
        if (waiter.state !== 'waiting') return
        waiter.state = 'settled'
        removeWaiter(state!, waiter)
        waiter.cleanup()
        cleanupKeyIfIdle(validKey, state!)
        const at = now()
        const waitedMs = Math.max(0, at - waiter.enqueuedAt)
        counters.aborts++
        waiter.reject(new LockAbortedError(validKey, signal?.reason))
        emitEvent({
          type: 'abort',
          key: validKey,
          ...(label !== undefined ? { label } : {}),
          at,
          waitedMs,
        })
      }

      const onTimeout = (): void => {
        if (waiter.state !== 'waiting') return
        waiter.state = 'settled'
        removeWaiter(state!, waiter)
        waiter.cleanup()
        cleanupKeyIfIdle(validKey, state!)
        const at = now()
        const waitedMs = Math.max(0, at - waiter.enqueuedAt)
        counters.timeouts++
        waiter.reject(new LockTimeoutError(validKey, timeoutMs!))
        safeLog('warn', 'lock acquisition timed out', {
          key: validKey,
          ...(label !== undefined ? { label } : {}),
          timeoutMs,
          waitedMs,
        })
        emitEvent({
          type: 'timeout',
          key: validKey,
          ...(label !== undefined ? { label } : {}),
          at,
          waitedMs,
          timeoutMs: timeoutMs!,
        })
      }

      enqueueWaiter(state!, waiter)
      counters.waits++

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
        abortListenerAttached = true
      }

      if (timeoutMs !== undefined) {
        let remainingMs = timeoutMs
        const scheduleChunk = (): void => {
          if (waiter.state !== 'waiting') return
          if (remainingMs <= MAX_LOCK_TIMER_DELAY_MS) {
            timeoutHandle = timers.setTimeout(() => {
              timeoutHandle = null
              onTimeout()
            }, remainingMs)
          } else {
            const chunk = MAX_LOCK_TIMER_DELAY_MS
            timeoutHandle = timers.setTimeout(() => {
              timeoutHandle = null
              remainingMs = Math.max(0, remainingMs - chunk)
              scheduleChunk()
            }, chunk)
          }
        }
        scheduleChunk()
      }

      emitEvent({
        type: 'wait',
        key: validKey,
        ...(label !== undefined ? { label } : {}),
        at: enqueuedAt,
        queueDepth: state!.waiterCount,
      })
    })
  }

  async function withLock<T>(
    key: string,
    fn: () => T | Promise<T>,
    acquireOptions?: LockAcquireOptions,
  ): Promise<T> {
    validateKey(key)
    validateAcquireOptions(acquireOptions)
    if (typeof fn !== 'function') {
      throw new LockValidationError('Lock callback "fn" must be a function.', key)
    }

    const handle = await acquire(key, acquireOptions)
    try {
      return await fn()
    } finally {
      handle.release()
    }
  }

  function getDiagnostics(filter?: LockDiagnosticsFilter): LockServiceDiagnostics {
    const namespace = validateDiagnosticsFilter(filter)
    const capturedAt = now()
    const entries: LockKeyDiagnostics[] = []
    let totalWaiting = 0

    for (const [key, state] of keys.entries()) {
      if (namespace !== undefined && !matchesLockNamespace(key, namespace)) continue
      const holder = state.holder
      const oldestWait = state.head
      totalWaiting += state.waiterCount
      entries.push({
        key,
        held: holder !== null,
        ...(holder?.label !== undefined ? { label: holder.label } : {}),
        heldSince: holder ? holder.acquiredAt : null,
        heldDurationMs: holder ? Math.max(0, capturedAt - holder.acquiredAt) : null,
        waitingCount: state.waiterCount,
        oldestWaitSince: oldestWait ? oldestWait.enqueuedAt : null,
        oldestWaitAgeMs: oldestWait ? Math.max(0, capturedAt - oldestWait.enqueuedAt) : null,
      })
    }

    entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

    return {
      disposed,
      capturedAt,
      activeKeyCount: entries.length,
      totalWaiting,
      keys: entries,
      counters: { ...counters },
    }
  }

  function isDisposed(): boolean {
    return disposed
  }

  function dispose(): void {
    if (disposed) return
    disposed = true

    const at = now()
    const pendingWaiters: WaiterNode[] = []
    for (const state of keys.values()) {
      let node = state.head
      while (node) {
        const next = node.next
        node.prev = null
        node.next = null
        if (node.state === 'waiting') {
          node.state = 'settled'
          node.cleanup()
          pendingWaiters.push(node)
        }
        node = next
      }
      state.head = null
      state.tail = null
      state.waiterCount = 0
      state.holder = null
    }
    keys.clear()

    counters.closedRejections += pendingWaiters.length

    for (const waiter of pendingWaiters) {
      waiter.reject(new LockClosedError(waiter.key))
    }

    if (pendingWaiters.length > 0) {
      safeLog('debug', 'lock service disposed with queued waiters', {
        rejectedWaiters: pendingWaiters.length,
      })
    }
    emitEvent({
      type: 'dispose',
      at,
      rejectedWaiters: pendingWaiters.length,
    })
  }

  return {
    withLock,
    acquire,
    tryAcquire,
    getDiagnostics,
    isDisposed,
    dispose,
  }
}
