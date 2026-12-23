import type { CheckoutSummary } from '@shared/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CHECKOUT_POLL_IDLE_MS,
  CHECKOUT_POLL_WORKING_MS,
  CHECKOUT_REFRESH_DEBOUNCE_MS,
} from '@renderer/state/checkoutRefreshScheduler'
import { CheckoutCoordinator } from '@renderer/state/checkoutCoordinator'

function makeCheckout(path: string, overrides: Partial<CheckoutSummary> = {}): CheckoutSummary {
  return {
    path,
    name: path.split('/').pop() ?? path,
    branch: 'main',
    sha: '1'.repeat(40),
    isMain: true,
    locked: false,
    missing: false,
    changed: 0,
    trackedChanged: 0,
    untrackedChanged: 0,
    ignoredUntrackedCount: 0,
    unpushed: 0,
    mergedIntoDefault: true,
    hasMergedCommits: false,
    ahead: 0,
    behind: 0,
    ...overrides,
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('CheckoutCoordinator', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('shares a single scan and scheduler across multiple subscribers to the same canonical repo', async () => {
    const initial = [makeCheckout('/repos/alpha')]
    const fetchCheckouts = vi.fn(async () => initial)
    const coordinator = new CheckoutCoordinator({ fetchCheckouts })

    const onPanel = vi.fn()
    const onIndicator = vi.fn()
    const onWip = vi.fn()

    const subA = coordinator.subscribe('/repos/alpha/.git', { fetchPath: '/repos/alpha', onUpdate: onPanel })
    const subB = coordinator.subscribe('/repos/alpha/.git/', { fetchPath: '/repos/alpha-wt', onUpdate: onIndicator })
    const subC = coordinator.subscribe('/repos/alpha/.git', { fetchPath: '/repos/alpha', onUpdate: onWip })

    await vi.advanceTimersByTimeAsync(0)
    expect(fetchCheckouts).toHaveBeenCalledTimes(1)
    expect(onPanel).toHaveBeenCalledTimes(1)
    expect(onIndicator).toHaveBeenCalledTimes(1)
    expect(onWip).toHaveBeenCalledTimes(1)
    expect(subB.getSnapshot().checkouts).toEqual(initial)

    // A late subscriber joining an active repo gets the cached snapshot with zero extra scans.
    const onLate = vi.fn()
    const subLate = coordinator.subscribe('/repos/alpha/.git', { fetchPath: '/repos/alpha', onUpdate: onLate })
    expect(subLate.getSnapshot().checkouts).toEqual(initial)
    expect(onLate).not.toHaveBeenCalled()
    expect(fetchCheckouts).toHaveBeenCalledTimes(1)

    // One idle poll fires for all four subscribers combined.
    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS)
    expect(fetchCheckouts).toHaveBeenCalledTimes(2)

    subA.unsubscribe()
    subB.unsubscribe()
    subC.unsubscribe()
    subLate.unsubscribe()
    coordinator.disposeAll()
  })

  it('aggregates working state across subscribers and switches between 2s and 5s cadences', async () => {
    const fetchCheckouts = vi.fn(async () => [makeCheckout('/repos/alpha')])
    const coordinator = new CheckoutCoordinator({ fetchCheckouts })

    const subA = coordinator.subscribe('/repos/alpha/.git', { fetchPath: '/repos/alpha', working: false })
    const subB = coordinator.subscribe('/repos/alpha/.git', { fetchPath: '/repos/alpha', working: false })

    await vi.advanceTimersByTimeAsync(0)
    expect(fetchCheckouts).toHaveBeenCalledTimes(1)

    // One subscriber working switches the shared scheduler to 2s cadence.
    subB.setWorking(true)
    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_WORKING_MS)
    expect(fetchCheckouts).toHaveBeenCalledTimes(2)

    // Setting the other subscriber to false keeps working cadence because subB is still working.
    subA.setWorking(false)
    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_WORKING_MS)
    expect(fetchCheckouts).toHaveBeenCalledTimes(3)

    // Unsubscribing the working subscriber drops cadence back to 5s idle.
    subB.unsubscribe()
    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_WORKING_MS)
    expect(fetchCheckouts).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS - CHECKOUT_POLL_WORKING_MS)
    expect(fetchCheckouts).toHaveBeenCalledTimes(4)

    subA.unsubscribe()
    coordinator.disposeAll()
  })

  it('routes notifyRepoChanged only to subscribed repositories with debouncing', async () => {
    const fetchCheckouts = vi.fn(async () => [makeCheckout('/repos/alpha')])
    const coordinator = new CheckoutCoordinator({ fetchCheckouts })

    // Unsubscribed repo change is a no-op.
    coordinator.notifyRepoChanged('/repos/unsubscribed', 'refs', '/repos/unsubscribed/.git')
    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS * 2)
    expect(fetchCheckouts).toHaveBeenCalledTimes(0)

    const sub = coordinator.subscribe('/repos/alpha/.git', { fetchPath: '/repos/alpha' })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchCheckouts).toHaveBeenCalledTimes(1)

    coordinator.notifyRepoChanged('/repos/alpha-wt', 'refs', '/repos/alpha/.git')
    coordinator.notifyRepoChanged('/repos/alpha', 'index', '/repos/alpha/.git')
    await vi.advanceTimersByTimeAsync(CHECKOUT_REFRESH_DEBOUNCE_MS - 1)
    expect(fetchCheckouts).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(fetchCheckouts).toHaveBeenCalledTimes(2)

    sub.unsubscribe()
    coordinator.disposeAll()
  })

  it('absorbs external updates, suppresses identical notifications, and resets backstop timers', async () => {
    const initial = [makeCheckout('/repos/alpha', { changed: 0 })]
    const updated = [makeCheckout('/repos/alpha', { changed: 2, trackedChanged: 2 })]
    const fetchCheckouts = vi.fn(async () => initial)
    const coordinator = new CheckoutCoordinator({ fetchCheckouts })
    const onUpdate = vi.fn()

    const sub = coordinator.subscribe('/repos/alpha/.git', { fetchPath: '/repos/alpha', onUpdate })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchCheckouts).toHaveBeenCalledTimes(1)
    expect(onUpdate).toHaveBeenCalledTimes(1)

    // Identical broadcast suppresses subscriber notification and pushes backstop forward.
    await vi.advanceTimersByTimeAsync(3_000)
    coordinator.receiveExternalUpdate('/repos/alpha/.git', initial)
    expect(onUpdate).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS - 1)
    expect(fetchCheckouts).toHaveBeenCalledTimes(1)

    // Changed broadcast updates subscribers immediately and pushes backstop forward again.
    coordinator.receiveExternalUpdate('/repos/alpha/.git', updated)
    expect(onUpdate).toHaveBeenCalledTimes(2)
    expect(sub.getSnapshot().checkouts).toEqual(updated)

    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS)
    expect(fetchCheckouts).toHaveBeenCalledTimes(2)

    sub.unsubscribe()
    coordinator.disposeAll()
  })

  it('passes force: true on refreshNow and coalesces concurrent forced requests', async () => {
    const second = deferred<CheckoutSummary[]>()
    const fetchCheckouts = vi
      .fn()
      .mockResolvedValueOnce([makeCheckout('/repos/alpha')])
      .mockImplementationOnce(() => second.promise)
    const coordinator = new CheckoutCoordinator({ fetchCheckouts })

    const sub = coordinator.subscribe('/repos/alpha/.git', { fetchPath: '/repos/alpha' })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchCheckouts).toHaveBeenCalledTimes(1)
    expect(fetchCheckouts).toHaveBeenLastCalledWith('/repos/alpha', undefined)

    const p1 = sub.refreshNow({ force: true })
    const p2 = sub.refreshNow({ force: true })
    expect(fetchCheckouts).toHaveBeenCalledTimes(2)
    expect(fetchCheckouts).toHaveBeenLastCalledWith('/repos/alpha', { force: true })

    second.resolve([makeCheckout('/repos/alpha', { changed: 1 })])
    await Promise.all([p1, p2])
    // Coalesced second request triggers at most one follow-up scan.
    expect(fetchCheckouts).toHaveBeenCalledTimes(3)

    sub.unsubscribe()
    coordinator.disposeAll()
  })

  it('discards stale in-flight results after last unsubscribe and preserves data on errors', async () => {
    const stale = deferred<CheckoutSummary[]>()
    const fetchCheckouts = vi.fn().mockImplementationOnce(() => stale.promise)
    const coordinator = new CheckoutCoordinator({ fetchCheckouts })
    const onUpdate = vi.fn()

    const sub = coordinator.subscribe('/repos/alpha/.git', { fetchPath: '/repos/alpha', onUpdate })
    sub.unsubscribe()
    stale.resolve([makeCheckout('/repos/alpha')])
    await vi.advanceTimersByTimeAsync(0)

    expect(onUpdate).not.toHaveBeenCalled()
    expect(coordinator.activeRepoKeys()).toEqual([])

    const good = [makeCheckout('/repos/beta', { changed: 3 })]
    const recovered = [makeCheckout('/repos/beta', { changed: 4 })]
    const betaFetch = vi
      .fn()
      .mockResolvedValueOnce(good)
      .mockRejectedValueOnce(new Error('transient git error'))
      .mockResolvedValueOnce(recovered)
    const betaCoord = new CheckoutCoordinator({ fetchCheckouts: betaFetch })
    const betaUpdate = vi.fn()
    const betaSub = betaCoord.subscribe('/repos/beta/.git', { fetchPath: '/repos/beta', onUpdate: betaUpdate })

    await vi.advanceTimersByTimeAsync(0)
    expect(betaSub.getSnapshot()).toEqual({ checkouts: good, error: '' })

    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS)
    expect(betaSub.getSnapshot()).toEqual({ checkouts: good, error: 'transient git error' })

    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS)
    expect(betaSub.getSnapshot()).toEqual({ checkouts: recovered, error: '' })

    betaSub.unsubscribe()
    betaCoord.disposeAll()
  })
})
