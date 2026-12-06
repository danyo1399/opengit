import { describe, expect, it } from 'vitest'
import { AutoFetchScheduler, type AutoFetchTarget } from '../src/renderer/src/state/autoFetchScheduler'

const MINUTE = 60_000

describe('AutoFetchScheduler', () => {
  it('schedules multiple open repositories independently and preserves elapsed time across re-syncs', () => {
    const scheduler = new AutoFetchScheduler()
    const targets: AutoFetchTarget[] = [
      { key: '/repos/one/.git', repoPath: '/repos/one', canFetch: true },
      { key: '/repos/two/.git', repoPath: '/repos/two', canFetch: true },
    ]

    // Opening targets initializes them at `now`, so nothing runs immediately.
    expect(scheduler.claimDue(targets, { enabled: true, intervalMinutes: 5, now: 1_000 })).toEqual([])

    // Re-syncing midway (e.g. tab switch) does not reset their elapsed interval.
    expect(scheduler.claimDue(targets, { enabled: true, intervalMinutes: 5, now: 1_000 + 3 * MINUTE })).toEqual([])

    // Once 5 minutes elapse, both become due even when only one tab was active.
    const due = scheduler.claimDue(targets, { enabled: true, intervalMinutes: 5, now: 1_000 + 5 * MINUTE })
    expect(due.map((item) => item.repoPath)).toEqual(['/repos/one', '/repos/two'])

    // In-flight targets are not claimed again until finished.
    expect(scheduler.claimDue(targets, { enabled: true, intervalMinutes: 5, now: 1_000 + 6 * MINUTE })).toEqual([])
  })

  it('skips busy or disabled targets without resetting their clock so they run as soon as ready', () => {
    const scheduler = new AutoFetchScheduler()
    const busyTargets: AutoFetchTarget[] = [{ key: '/repos/one/.git', repoPath: '/repos/one', canFetch: false }]

    expect(scheduler.claimDue(busyTargets, { enabled: true, intervalMinutes: 5, now: 0 })).toEqual([])
    expect(scheduler.claimDue(busyTargets, { enabled: true, intervalMinutes: 5, now: 5 * MINUTE })).toEqual([])

    // Also skips when disabled without losing the elapsed time.
    const readyTargets: AutoFetchTarget[] = [{ key: '/repos/one/.git', repoPath: '/repos/one', canFetch: true }]
    expect(scheduler.claimDue(readyTargets, { enabled: false, intervalMinutes: 5, now: 5 * MINUTE + 10_000 })).toEqual([])

    // As soon as enabled and no longer busy, it claims immediately on the next tick.
    const due = scheduler.claimDue(readyTargets, { enabled: true, intervalMinutes: 5, now: 5 * MINUTE + 30_000 })
    expect(due).toHaveLength(1)
  })

  it('resets the interval after manual fetch/pull and retries failed targets when back online', () => {
    const scheduler = new AutoFetchScheduler()
    const targets: AutoFetchTarget[] = [{ key: '/repos/one/.git', repoPath: '/repos/one', canFetch: true }]

    scheduler.syncTargets(targets, 0)
    // Manual fetch at 4 minutes resets the 5-minute countdown.
    scheduler.markFetched('/repos/one/.git', 4 * MINUTE)
    expect(scheduler.claimDue(targets, { enabled: true, intervalMinutes: 5, now: 6 * MINUTE })).toEqual([])

    const due = scheduler.claimDue(targets, { enabled: true, intervalMinutes: 5, now: 9 * MINUTE })
    expect(due).toHaveLength(1)
    scheduler.finish('/repos/one/.git', false, 9 * MINUTE + 1000)

    // Before the next interval, it waits unless `retryFailed()` is called (e.g. online event).
    expect(scheduler.claimDue(targets, { enabled: true, intervalMinutes: 5, now: 10 * MINUTE })).toEqual([])
    scheduler.retryFailed()
    expect(scheduler.claimDue(targets, { enabled: true, intervalMinutes: 5, now: 10 * MINUTE })).toHaveLength(1)
  })

  it('prunes closed repositories', () => {
    const scheduler = new AutoFetchScheduler()
    const target: AutoFetchTarget = { key: '/repos/one/.git', repoPath: '/repos/one', canFetch: true }
    scheduler.syncTargets([target], 0)
    scheduler.syncTargets([], 2 * MINUTE)
    // Re-opening resets its clock to the new open time (5m), so 7m is not due yet, 10m is.
    expect(scheduler.claimDue([target], { enabled: true, intervalMinutes: 5, now: 5 * MINUTE })).toEqual([])
    expect(scheduler.claimDue([target], { enabled: true, intervalMinutes: 5, now: 7 * MINUTE })).toEqual([])
    expect(scheduler.claimDue([target], { enabled: true, intervalMinutes: 5, now: 10 * MINUTE })).toHaveLength(1)
  })
})
