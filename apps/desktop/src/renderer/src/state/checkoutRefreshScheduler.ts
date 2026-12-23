/**
 * Pure adaptive scheduler and value-based trigger keys for refreshing repository
 * checkout summaries in the Agents panel. Kept free of DOM, Electron, and
 * Zustand imports so it can run directly in Node unit tests.
 */
import type { WorkingTreeStatus, Worktree } from '@opengit/core'
import { isRunningAgentSession, type AgentSessionStatusLike } from '@shared/worktreeStatus'
import { isSameOrSubpath, samePath } from '@renderer/util/paths'

export const CHECKOUT_REFRESH_DEBOUNCE_MS = 1_000
export const CHECKOUT_POLL_WORKING_MS = 2_000
export const CHECKOUT_POLL_IDLE_MS = 5_000

/** Stable value key for the parts of `WorkingTreeStatus` that affect checkout summaries. */
export function checkoutStatusKey(status: WorkingTreeStatus | null): string {
  if (!status) return ''
  const head =
    status.head.type === 'branch'
      ? `b:${status.head.name}:${status.head.sha}`
      : status.head.type === 'detached'
        ? `d:${status.head.sha}`
        : `u:${status.head.name}`
  const branch = status.branch
    ? `${status.branch.upstream ?? ''}:${status.branch.ahead}:${status.branch.behind}:${status.branch.gone ? 1 : 0}`
    : ''
  const files = status.files
    .map((file) => `${file.path}\0${file.kind}\0${file.untracked ? 1 : 0}\0${file.conflicted ? 1 : 0}`)
    .join('\n')
  return `${head}\u0001${branch}\u0001${files}`
}

/** Stable value key for the linked worktree list structure and metadata. */
export function checkoutWorktreesKey(worktrees: readonly Worktree[]): string {
  return worktrees
    .map((wt) => `${wt.path}\0${wt.branch ?? ''}\0${wt.sha}\0${wt.locked ? 1 : 0}\0${wt.prunable ? 1 : 0}`)
    .join('\n')
}

/** Stable value key for configured ignored-artifact patterns. */
export function ignoredArtifactPatternsKey(patterns: readonly string[]): string {
  return patterns.join('\0')
}

/** True when any agent terminal session or built-in agent chat is actively working in this repository's checkouts. */
export function hasWorkingAgentForRepo(params: {
  checkoutPaths: readonly string[]
  sessions: Record<string, readonly { tab: AgentSessionStatusLike; repoPath: string; cwd: string }[]>
  runningChats: Record<string, { cwd: string; waitingApproval: boolean }>
}): boolean {
  const { checkoutPaths, sessions, runningChats } = params
  const inRepo = (cwd: string, holderRepoPath?: string): boolean =>
    checkoutPaths.some((p) => isSameOrSubpath(cwd, p)) ||
    (holderRepoPath !== undefined && checkoutPaths.some((p) => samePath(holderRepoPath, p)))

  for (const list of Object.values(sessions)) {
    for (const session of list) {
      if (isRunningAgentSession(session.tab) && inRepo(session.cwd, session.repoPath)) {
        return true
      }
    }
  }
  for (const chat of Object.values(runningChats)) {
    if (!chat.waitingApproval && inRepo(chat.cwd)) {
      return true
    }
  }
  return false
}

export interface CheckoutRefreshSchedulerOptions {
  run: () => Promise<void>
  debounceMs?: number
  workingIntervalMs?: number
  idleIntervalMs?: number
  working?: boolean
  now?: () => number
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void
}

/**
 * Coordinates initial loads, debounced reactive refreshes, explicit immediate
 * refreshes, and adaptive periodic polling for checkout summaries without
 * stacking scans or allowing overlapping RPCs.
 */
export class CheckoutRefreshScheduler {
  private readonly run: () => Promise<void>
  private readonly debounceMs: number
  private readonly workingIntervalMs: number
  private readonly idleIntervalMs: number
  private readonly now: () => number
  private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  private readonly clearTimeoutFn: (id: ReturnType<typeof setTimeout>) => void

  private disposed = false
  private started = false
  private working: boolean
  private inFlight = false
  private currentRun: Promise<void> | null = null
  private lastCompletedAt: number | null = null
  private pendingDebounceDueAt: number | null = null
  private pendingImmediate = false
  private pendingImmediateWaiters: Array<() => void> = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private timerDueAt: number | null = null

  constructor(options: CheckoutRefreshSchedulerOptions) {
    this.run = options.run
    this.debounceMs = options.debounceMs ?? CHECKOUT_REFRESH_DEBOUNCE_MS
    this.workingIntervalMs = options.workingIntervalMs ?? CHECKOUT_POLL_WORKING_MS
    this.idleIntervalMs = options.idleIntervalMs ?? CHECKOUT_POLL_IDLE_MS
    this.working = options.working ?? false
    this.now = options.now ?? (() => Date.now())
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((id) => clearTimeout(id))
  }

  /** Begin scheduling and execute the initial scan once. */
  start(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.started) return this.currentRun ?? Promise.resolve()
    this.started = true
    return this.refreshNow()
  }

  /** Update whether an agent is actively working in this repository. */
  setWorking(next: boolean): void {
    if (this.disposed || this.working === next) return
    this.working = next
    if (!this.started || this.inFlight) return
    this.armTimer()
  }

  /** Request a debounced scan, coalescing bursts of reactive changes into a single run. */
  schedule(): void {
    if (this.disposed || !this.started) return
    this.pendingDebounceDueAt = this.now() + this.debounceMs
    if (this.inFlight) return
    this.armTimer()
  }

  /** Request an immediate scan, coalescing concurrent requests into at most one follow-up run. */
  refreshNow(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    this.pendingDebounceDueAt = null
    if (this.inFlight) {
      this.pendingImmediate = true
      return new Promise<void>((resolve) => {
        this.pendingImmediateWaiters.push(resolve)
      })
    }
    return this.execute()
  }

  /** Record that a fresh scan completed externally (e.g., broadcast from another window) and push the backstop timer forward. */
  noteExternalCompletion(): void {
    if (this.disposed || !this.started || this.inFlight) return
    this.lastCompletedAt = this.now()
    this.pendingDebounceDueAt = null
    this.armTimer()
  }

  /** Cancel pending timers, unblock waiting immediate callers, and ignore future calls. */
  dispose(): void {
    this.disposed = true
    this.pendingDebounceDueAt = null
    this.pendingImmediate = false
    this.clearTimer()
    this.resolveImmediateWaiters()
  }

  private intervalMs(): number {
    return this.working ? this.workingIntervalMs : this.idleIntervalMs
  }

  private nextDueAt(): number | null {
    if (this.disposed || !this.started || this.inFlight) return null
    const pollDueAt = (this.lastCompletedAt ?? this.now()) + this.intervalMs()
    if (this.pendingDebounceDueAt === null) return pollDueAt
    if (this.working) {
      const minAllowed = this.lastCompletedAt !== null ? this.lastCompletedAt + this.workingIntervalMs : this.now()
      return Math.min(pollDueAt, Math.max(this.pendingDebounceDueAt, minAllowed))
    }
    return Math.min(pollDueAt, this.pendingDebounceDueAt)
  }

  private armTimer(): void {
    const dueAt = this.nextDueAt()
    if (dueAt === null) {
      this.clearTimer()
      return
    }
    if (this.timer !== null && this.timerDueAt === dueAt) return
    this.clearTimer()
    this.timerDueAt = dueAt
    const delay = Math.max(0, dueAt - this.now())
    this.timer = this.setTimeoutFn(() => {
      this.timer = null
      this.timerDueAt = null
      if (!this.disposed && !this.inFlight) {
        void this.execute()
      }
    }, delay)
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer)
      this.timer = null
      this.timerDueAt = null
    }
  }

  private resolveImmediateWaiters(): void {
    if (this.pendingImmediateWaiters.length === 0) return
    const waiters = this.pendingImmediateWaiters
    this.pendingImmediateWaiters = []
    for (const resolve of waiters) resolve()
  }

  private execute(): Promise<void> {
    this.clearTimer()
    this.inFlight = true
    this.pendingDebounceDueAt = null
    this.pendingImmediate = false

    const runPromise = (async () => {
      try {
        await this.run()
      } catch {
        // Keep polling after transient failures; the caller handles surfacing errors.
      } finally {
        this.inFlight = false
        this.currentRun = null
        if (this.disposed) {
          this.resolveImmediateWaiters()
          return
        }
        this.lastCompletedAt = this.now()
        if (this.pendingImmediate) {
          const waiters = this.pendingImmediateWaiters
          this.pendingImmediateWaiters = []
          const followUp = this.execute()
          void followUp.finally(() => {
            for (const resolve of waiters) resolve()
          })
        } else {
          this.armTimer()
        }
      }
    })()

    this.currentRun = runPromise
    return runPromise
  }
}
