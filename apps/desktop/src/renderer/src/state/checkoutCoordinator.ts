/**
 * Pure single-owner coordinator for repository checkout summaries across the
 * renderer. Owns at most one `CheckoutRefreshScheduler` per canonical repository
 * key, aggregates working state across subscribers, routes event-driven
 * invalidations, and absorbs cross-window broadcast updates. Kept free of DOM,
 * Electron, React, and Zustand imports so it can run directly in Node tests.
 */
import type { CheckoutsOptions } from '@shared/api'
import type { CheckoutSummary, RepoChangeReason } from '@shared/types'
import { pathKey, samePath } from '@renderer/util/paths'
import { CheckoutRefreshScheduler } from '@renderer/state/checkoutRefreshScheduler'

export interface CheckoutRepoSnapshot {
  checkouts: CheckoutSummary[] | null
  error: string
}

export interface CheckoutSubscriptionOptions {
  fetchPath: string
  working?: boolean
  onUpdate?: (snapshot: CheckoutRepoSnapshot) => void
}

export interface CheckoutSubscription {
  setFetchPath: (fetchPath: string) => void
  setWorking: (working: boolean) => void
  schedule: () => void
  refreshNow: (options?: { force?: boolean }) => Promise<void>
  getSnapshot: () => CheckoutRepoSnapshot
  unsubscribe: () => void
}

export interface CheckoutCoordinatorOptions {
  fetchCheckouts: (repoPath: string, options?: CheckoutsOptions) => Promise<CheckoutSummary[]>
  formatError?: (error: unknown) => string
  debounceMs?: number
  workingIntervalMs?: number
  idleIntervalMs?: number
  now?: () => number
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void
}

interface SubscriberRecord {
  fetchPath: string
  working: boolean
  onUpdate?: (snapshot: CheckoutRepoSnapshot) => void
}

interface RepoChannel {
  key: string
  scheduler: CheckoutRefreshScheduler
  subscribers: Set<SubscriberRecord>
  fetchPath: string
  nextRunForce: boolean
  snapshot: CheckoutRepoSnapshot
  signature: string
}

const EMPTY_SNAPSHOT: CheckoutRepoSnapshot = { checkouts: null, error: '' }

function defaultFormatError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export class CheckoutCoordinator {
  private readonly fetchCheckouts: (repoPath: string, options?: CheckoutsOptions) => Promise<CheckoutSummary[]>
  private readonly formatError: (error: unknown) => string
  private readonly schedulerOptions: Omit<CheckoutCoordinatorOptions, 'fetchCheckouts' | 'formatError'>
  private readonly channels = new Map<string, RepoChannel>()

  constructor(options: CheckoutCoordinatorOptions) {
    this.fetchCheckouts = options.fetchCheckouts
    this.formatError = options.formatError ?? defaultFormatError
    this.schedulerOptions = {
      ...(options.debounceMs !== undefined ? { debounceMs: options.debounceMs } : {}),
      ...(options.workingIntervalMs !== undefined ? { workingIntervalMs: options.workingIntervalMs } : {}),
      ...(options.idleIntervalMs !== undefined ? { idleIntervalMs: options.idleIntervalMs } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.setTimeoutFn !== undefined ? { setTimeoutFn: options.setTimeoutFn } : {}),
      ...(options.clearTimeoutFn !== undefined ? { clearTimeoutFn: options.clearTimeoutFn } : {}),
    }
  }

  subscribe(repoKey: string, options: CheckoutSubscriptionOptions): CheckoutSubscription {
    const key = pathKey(repoKey)
    const subscriber: SubscriberRecord = {
      fetchPath: options.fetchPath,
      working: Boolean(options.working),
      onUpdate: options.onUpdate,
    }

    let channel = this.channels.get(key)
    let created = false
    if (!channel) {
      created = true
      const createdChannel: RepoChannel = {
        key,
        scheduler: null as unknown as CheckoutRefreshScheduler,
        subscribers: new Set(),
        fetchPath: options.fetchPath,
        nextRunForce: false,
        snapshot: EMPTY_SNAPSHOT,
        signature: '',
      }
      createdChannel.scheduler = new CheckoutRefreshScheduler({
        ...this.schedulerOptions,
        working: subscriber.working,
        run: () => this.runChannel(createdChannel),
      })
      channel = createdChannel
      this.channels.set(key, channel)
    }

    channel.subscribers.add(subscriber)
    if (options.fetchPath) channel.fetchPath = options.fetchPath
    this.syncWorking(channel)
    if (created) {
      void channel.scheduler.start()
    }

    let active = true
    const currentChannel = channel
    return {
      setFetchPath: (nextPath: string) => {
        if (!active || !nextPath) return
        subscriber.fetchPath = nextPath
        currentChannel.fetchPath = nextPath
      },
      setWorking: (nextWorking: boolean) => {
        if (!active || subscriber.working === nextWorking) return
        subscriber.working = nextWorking
        this.syncWorking(currentChannel)
      },
      schedule: () => {
        if (!active) return
        currentChannel.scheduler.schedule()
      },
      refreshNow: (refreshOptions?: { force?: boolean }) => {
        if (!active) return Promise.resolve()
        if (refreshOptions?.force !== false) currentChannel.nextRunForce = true
        return currentChannel.scheduler.refreshNow()
      },
      getSnapshot: () => currentChannel.snapshot,
      unsubscribe: () => {
        if (!active) return
        active = false
        currentChannel.subscribers.delete(subscriber)
        if (currentChannel.subscribers.size === 0) {
          currentChannel.scheduler.dispose()
          if (this.channels.get(key) === currentChannel) {
            this.channels.delete(key)
          }
          return
        }
        // Keep fetchPath pointing at a remaining subscriber's path.
        const fallback = currentChannel.subscribers.values().next().value
        if (fallback?.fetchPath) currentChannel.fetchPath = fallback.fetchPath
        this.syncWorking(currentChannel)
      },
    }
  }

  schedule(repoKey: string): void {
    const channel = this.channels.get(pathKey(repoKey))
    if (channel) channel.scheduler.schedule()
  }

  refreshNow(repoKey: string, options: { force?: boolean } = {}): Promise<void> {
    const channel = this.channels.get(pathKey(repoKey))
    if (!channel) return Promise.resolve()
    if (options.force !== false) channel.nextRunForce = true
    return channel.scheduler.refreshNow()
  }

  notifyRepoChanged(repoPath: string, _reason: RepoChangeReason, commonDir?: string): void {
    const matched = new Set<RepoChannel>()
    if (commonDir) {
      const byCommon = this.channels.get(pathKey(commonDir))
      if (byCommon) matched.add(byCommon)
    }
    const byPath = this.channels.get(pathKey(repoPath))
    if (byPath) matched.add(byPath)
    if (matched.size === 0) {
      for (const channel of this.channels.values()) {
        if (
          samePath(channel.fetchPath, repoPath) ||
          channel.snapshot.checkouts?.some((checkout) => samePath(checkout.path, repoPath))
        ) {
          matched.add(channel)
        }
      }
    }
    for (const channel of matched) {
      channel.scheduler.schedule()
    }
  }

  receiveExternalUpdate(commonDir: string, checkouts: readonly CheckoutSummary[]): void {
    const matched = new Set<RepoChannel>()
    const byCommon = this.channels.get(pathKey(commonDir))
    if (byCommon) matched.add(byCommon)
    if (matched.size === 0) {
      for (const channel of this.channels.values()) {
        if (checkouts.some((checkout) => samePath(checkout.path, channel.fetchPath))) {
          matched.add(channel)
        }
      }
    }
    for (const channel of matched) {
      this.applyCheckouts(channel, [...checkouts])
      channel.scheduler.noteExternalCompletion()
    }
  }

  getSnapshot(repoKey: string): CheckoutRepoSnapshot {
    return this.channels.get(pathKey(repoKey))?.snapshot ?? EMPTY_SNAPSHOT
  }

  activeRepoKeys(): string[] {
    return [...this.channels.keys()]
  }

  disposeAll(): void {
    for (const channel of this.channels.values()) {
      channel.scheduler.dispose()
    }
    this.channels.clear()
  }

  private syncWorking(channel: RepoChannel): void {
    let anyWorking = false
    for (const subscriber of channel.subscribers) {
      if (subscriber.working) {
        anyWorking = true
        break
      }
    }
    channel.scheduler.setWorking(anyWorking)
  }

  private async runChannel(channel: RepoChannel): Promise<void> {
    const force = channel.nextRunForce
    channel.nextRunForce = false
    try {
      const next = await this.fetchCheckouts(channel.fetchPath, force ? { force: true } : undefined)
      if (this.channels.get(channel.key) !== channel) return
      this.applyCheckouts(channel, next)
    } catch (cause) {
      if (this.channels.get(channel.key) !== channel) return
      const nextError = this.formatError(cause)
      if (channel.snapshot.error === nextError) return
      channel.snapshot = { checkouts: channel.snapshot.checkouts, error: nextError }
      this.notifySubscribers(channel)
    }
  }

  private applyCheckouts(channel: RepoChannel, next: CheckoutSummary[]): void {
    const nextSignature = JSON.stringify(next)
    if (channel.snapshot.checkouts !== null && channel.snapshot.error === '' && channel.signature === nextSignature) {
      return
    }
    channel.signature = nextSignature
    channel.snapshot = { checkouts: next, error: '' }
    this.notifySubscribers(channel)
  }

  private notifySubscribers(channel: RepoChannel): void {
    for (const subscriber of [...channel.subscribers]) {
      subscriber.onUpdate?.(channel.snapshot)
    }
  }
}
