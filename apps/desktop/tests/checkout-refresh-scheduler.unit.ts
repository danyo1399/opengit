import type { WorkingTreeStatus, Worktree } from '@opengit/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CHECKOUT_POLL_IDLE_MS,
  CHECKOUT_POLL_WORKING_MS,
  CHECKOUT_REFRESH_DEBOUNCE_MS,
  CheckoutRefreshScheduler,
  checkoutStatusKey,
  checkoutWorktreesKey,
  hasWorkingAgentForRepo,
  ignoredArtifactPatternsKey,
} from '@renderer/state/checkoutRefreshScheduler'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('CheckoutRefreshScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('polls at most once per 5s window while idle', async () => {
    const run = vi.fn(async () => undefined)
    const scheduler = new CheckoutRefreshScheduler({ run, working: false })

    await scheduler.start()
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS - 1)
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS)
    expect(run).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS)
    expect(run).toHaveBeenCalledTimes(4)

    scheduler.dispose()
  })

  it('polls at most once per 2s window while working, independent of status churn', async () => {
    const run = vi.fn(async () => undefined)
    const scheduler = new CheckoutRefreshScheduler({ run, working: true })

    await scheduler.start()
    expect(run).toHaveBeenCalledTimes(1)

    // Simulate a burst of agent:status updates toggling/re-asserting working and scheduling refreshes.
    for (let t = 0; t < 18; t++) {
      await vi.advanceTimersByTimeAsync(100)
      scheduler.setWorking(true)
      scheduler.setWorking(false)
      scheduler.setWorking(true)
      scheduler.schedule()
    }
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(200)
    expect(run).toHaveBeenCalledTimes(2)

    // Continue churning over another 2s window.
    for (let t = 0; t < 19; t++) {
      await vi.advanceTimersByTimeAsync(100)
      scheduler.setWorking(true)
      scheduler.schedule()
    }
    expect(run).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(100)
    expect(run).toHaveBeenCalledTimes(3)

    scheduler.dispose()
  })

  it('coalesces a burst of debounced idle schedules into one scan and resets the 5s poll floor', async () => {
    const run = vi.fn(async () => undefined)
    const scheduler = new CheckoutRefreshScheduler({ run, working: false })

    await scheduler.start()
    expect(run).toHaveBeenCalledTimes(1)

    // Fire 10 events across 900ms (100ms apart).
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(100)
      scheduler.schedule()
    }
    // Last schedule happened at t = 1000ms -> due at t = 2000ms.
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(CHECKOUT_REFRESH_DEBOUNCE_MS - 1)
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(2)

    // Old 5s poll from t = 0 must NOT stack on top of the t = 2000ms scan.
    await vi.advanceTimersByTimeAsync(4_999)
    expect(run).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(3)

    scheduler.dispose()
  })

  it('adapts poll timing cleanly across idle <-> working transitions', async () => {
    const run = vi.fn(async () => undefined)
    const scheduler = new CheckoutRefreshScheduler({ run, working: false })

    await scheduler.start()
    expect(run).toHaveBeenCalledTimes(1)

    // idle -> working at t = 1500ms respects the 2s floor (fires at t = 2000ms).
    await vi.advanceTimersByTimeAsync(1_500)
    scheduler.setWorking(true)
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(499)
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(2)

    // working -> idle at t = 3000ms (1000ms after last completion) extends next scan to t = 7000ms.
    await vi.advanceTimersByTimeAsync(1_000)
    scheduler.setWorking(false)
    await vi.advanceTimersByTimeAsync(3_999)
    expect(run).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(3)

    // idle -> working at t = 10500ms (3500ms after last completion, >= 2s) triggers promptly and polls every 2s.
    await vi.advanceTimersByTimeAsync(3_500)
    scheduler.setWorking(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(run).toHaveBeenCalledTimes(4)

    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_WORKING_MS)
    expect(run).toHaveBeenCalledTimes(5)

    scheduler.dispose()
  })

  it('coalesces concurrent refreshNow calls into a single follow-up scan and resolves all waiters after it finishes', async () => {
    const first = deferred()
    const second = deferred()
    const run = vi.fn<() => Promise<void>>().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const scheduler = new CheckoutRefreshScheduler({ run, working: false })

    const startPromise = scheduler.start()
    expect(run).toHaveBeenCalledTimes(1)

    let resolvedA = false
    let resolvedB = false
    const pA = scheduler.refreshNow().then(() => {
      resolvedA = true
    })
    const pB = scheduler.refreshNow().then(() => {
      resolvedB = true
    })
    expect(run).toHaveBeenCalledTimes(1)

    first.resolve()
    await startPromise
    expect(run).toHaveBeenCalledTimes(2)
    expect(resolvedA).toBe(false)
    expect(resolvedB).toBe(false)

    second.resolve()
    await Promise.all([pA, pB])
    expect(resolvedA).toBe(true)
    expect(resolvedB).toBe(true)
    expect(run).toHaveBeenCalledTimes(2)

    scheduler.dispose()
  })

  it('preserves a schedule call made mid-flight and respects debounce/working floor after completion', async () => {
    const first = deferred()
    const run = vi.fn<() => Promise<void>>().mockReturnValueOnce(first.promise).mockResolvedValue(undefined)
    const scheduler = new CheckoutRefreshScheduler({ run, working: false })

    const startPromise = scheduler.start()
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(200)
    scheduler.schedule() // due at t = 1200ms

    await vi.advanceTimersByTimeAsync(100)
    first.resolve() // completes at t = 300ms
    await startPromise
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(899)
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(2)

    scheduler.dispose()
  })

  it('waits a full interval after a slow scan completes instead of spinning back-to-back', async () => {
    const first = deferred()
    const run = vi.fn<() => Promise<void>>().mockReturnValueOnce(first.promise).mockResolvedValue(undefined)
    const scheduler = new CheckoutRefreshScheduler({ run, working: true })

    const startPromise = scheduler.start()
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(8_000)
    expect(run).toHaveBeenCalledTimes(1)

    first.resolve()
    await startPromise
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_WORKING_MS - 1)
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(2)

    scheduler.dispose()
  })

  it('continues polling after a rejected run', async () => {
    const run = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined)
    const scheduler = new CheckoutRefreshScheduler({ run, working: false })

    await scheduler.start()
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS)
    expect(run).toHaveBeenCalledTimes(2)

    scheduler.dispose()
  })

  it('cancels pending timers, unblocks refreshNow waiters, and ignores calls after dispose', async () => {
    const first = deferred()
    const run = vi.fn<() => Promise<void>>().mockReturnValueOnce(first.promise).mockResolvedValue(undefined)
    const scheduler = new CheckoutRefreshScheduler({ run, working: false })

    const startPromise = scheduler.start()
    let waiterResolved = false
    const waiter = scheduler.refreshNow().then(() => {
      waiterResolved = true
    })

    scheduler.dispose()
    await waiter
    expect(waiterResolved).toBe(true)

    first.resolve()
    await startPromise

    scheduler.schedule()
    scheduler.setWorking(true)
    await scheduler.refreshNow()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('pushes the backstop poll timer forward and clears pending debounce on noteExternalCompletion', async () => {
    const run = vi.fn(async () => undefined)
    const scheduler = new CheckoutRefreshScheduler({ run, working: false })

    await scheduler.start()
    expect(run).toHaveBeenCalledTimes(1)

    // Schedule a debounced refresh at t = 2000ms (due at t = 3000ms).
    await vi.advanceTimersByTimeAsync(2_000)
    scheduler.schedule()

    // External update completes at t = 2500ms -> clears debounce and resets idle timer to t = 7500ms.
    await vi.advanceTimersByTimeAsync(500)
    scheduler.noteExternalCompletion()

    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS - 1)
    expect(run).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(2)

    // Calling noteExternalCompletion while a scan is in flight or after dispose is a no-op.
    const slow = deferred()
    const slowRun = vi.fn(() => slow.promise)
    const slowScheduler = new CheckoutRefreshScheduler({ run: slowRun, working: false })
    const startPromise = slowScheduler.start()
    slowScheduler.noteExternalCompletion()
    slow.resolve()
    await startPromise
    expect(slowRun).toHaveBeenCalledTimes(1)

    slowScheduler.dispose()
    slowScheduler.noteExternalCompletion()
    await vi.advanceTimersByTimeAsync(CHECKOUT_POLL_IDLE_MS * 2)
    expect(slowRun).toHaveBeenCalledTimes(1)

    scheduler.dispose()
  })
})

describe('checkout refresh trigger keys', () => {
  const baseStatus = (): WorkingTreeStatus => ({
    head: { type: 'branch', name: 'main', sha: 'a'.repeat(40) },
    branch: { name: 'main', upstream: 'origin/main', ahead: 1, behind: 0, gone: false },
    files: [{ path: 'src/index.ts', indexStatus: ' ', worktreeStatus: 'M', kind: 'modified', staged: false, unstaged: true, untracked: false, conflicted: false }],
    clean: false,
    stagedCount: 0,
    unstagedCount: 1,
    untrackedCount: 0,
    conflictCount: 0,
  })

  const baseWorktree = (): Worktree => ({
    path: '/repo',
    name: 'repo',
    branch: 'refs/heads/main',
    sha: 'a'.repeat(40),
    isMain: true,
    isBare: false,
    locked: false,
    prunable: false,
  })

  it('computes stable checkoutStatusKey values and detects meaningful changes', () => {
    expect(checkoutStatusKey(null)).toBe('')
    const key1 = checkoutStatusKey(baseStatus())
    expect(key1).toBe(checkoutStatusKey(baseStatus()))

    const headChanged = baseStatus()
    headChanged.head = { type: 'branch', name: 'main', sha: 'b'.repeat(40) }
    expect(checkoutStatusKey(headChanged)).not.toBe(key1)

    const detached = baseStatus()
    detached.head = { type: 'detached', sha: 'a'.repeat(40) }
    expect(checkoutStatusKey(detached)).not.toBe(key1)

    const unborn = baseStatus()
    unborn.head = { type: 'unborn', name: 'main' }
    expect(checkoutStatusKey(unborn)).not.toBe(key1)

    const trackingChanged = baseStatus()
    trackingChanged.branch = { ...trackingChanged.branch!, ahead: 2 }
    expect(checkoutStatusKey(trackingChanged)).not.toBe(key1)

    const fileChanged = baseStatus()
    fileChanged.files = [
      ...fileChanged.files,
      { path: 'notes.md', indexStatus: '?', worktreeStatus: '?', kind: 'untracked', staged: false, unstaged: false, untracked: true, conflicted: false },
    ]
    expect(checkoutStatusKey(fileChanged)).not.toBe(key1)
  })

  it('computes stable checkoutWorktreesKey values and detects metadata changes', () => {
    const key1 = checkoutWorktreesKey([baseWorktree()])
    expect(key1).toBe(checkoutWorktreesKey([baseWorktree()]))

    expect(checkoutWorktreesKey([{ ...baseWorktree(), locked: true }])).not.toBe(key1)
    expect(checkoutWorktreesKey([{ ...baseWorktree(), prunable: true }])).not.toBe(key1)
    expect(checkoutWorktreesKey([{ ...baseWorktree(), branch: 'refs/heads/feat' }])).not.toBe(key1)
    expect(checkoutWorktreesKey([{ ...baseWorktree(), sha: 'c'.repeat(40) }])).not.toBe(key1)
    expect(checkoutWorktreesKey([{ ...baseWorktree(), path: '/repo-wt' }])).not.toBe(key1)
  })

  it('computes stable ignoredArtifactPatternsKey values and detects pattern changes', () => {
    const key1 = ignoredArtifactPatternsKey(['node_modules/', 'dist/'])
    expect(key1).toBe(ignoredArtifactPatternsKey(['node_modules/', 'dist/']))
    expect(ignoredArtifactPatternsKey(['node_modules/', 'target/'])).not.toBe(key1)
  })
})

describe('hasWorkingAgentForRepo', () => {
  const checkoutPaths = ['/repos/alpha', '/repos/alpha-wt']

  it('returns true for hookless or working terminal sessions in the repo or its subpaths', () => {
    expect(
      hasWorkingAgentForRepo({
        checkoutPaths,
        sessions: {
          '/repos/alpha/sub': [{ tab: { exitCode: null, agent: {} }, repoPath: '/repos/alpha', cwd: '/repos/alpha/sub' }],
        },
        runningChats: {},
      }),
    ).toBe(true)

    expect(
      hasWorkingAgentForRepo({
        checkoutPaths,
        sessions: {
          '/repos/alpha-wt': [
            { tab: { exitCode: null, agent: { status: { activity: 'working' } } }, repoPath: '/other', cwd: '/repos/alpha-wt' },
          ],
        },
        runningChats: {},
      }),
    ).toBe(true)

    expect(
      hasWorkingAgentForRepo({
        checkoutPaths,
        sessions: {
          '/external': [
            { tab: { exitCode: null, agent: { status: { activity: 'working' } } }, repoPath: '/repos/alpha', cwd: '/external' },
          ],
        },
        runningChats: {},
      }),
    ).toBe(true)
  })

  it('keeps unverified startup sessions in the working checkout poll until legitimate readiness', () => {
    for (const activity of ['ready', 'done', 'failed', 'ended'] as const) {
      expect(
        hasWorkingAgentForRepo({
          checkoutPaths,
          sessions: {
            '/repos/alpha': [
              {
                tab: {
                  exitCode: null,
                  agent: { startupState: 'unverified', status: { activity } },
                },
                repoPath: '/repos/alpha',
                cwd: '/repos/alpha',
              },
            ],
          },
          runningChats: {},
        }),
      ).toBe(true)
    }
  })

  it('returns true for non-waiting agent chats in the repo and false when waiting approval', () => {
    expect(
      hasWorkingAgentForRepo({
        checkoutPaths,
        sessions: {},
        runningChats: { c1: { cwd: '/repos/alpha/packages/app', waitingApproval: false } },
      }),
    ).toBe(true)

    expect(
      hasWorkingAgentForRepo({
        checkoutPaths,
        sessions: {},
        runningChats: { c1: { cwd: '/repos/alpha', waitingApproval: true } },
      }),
    ).toBe(false)
  })

  it('returns false for ready, waiting, done, failed, exited sessions and agents in unrelated repos', () => {
    for (const activity of ['ready', 'waiting', 'done', 'failed', 'ended'] as const) {
      expect(
        hasWorkingAgentForRepo({
          checkoutPaths,
          sessions: {
            '/repos/alpha': [
              { tab: { exitCode: null, agent: { status: { activity } } }, repoPath: '/repos/alpha', cwd: '/repos/alpha' },
            ],
          },
          runningChats: {},
        }),
      ).toBe(false)
    }

    expect(
      hasWorkingAgentForRepo({
        checkoutPaths,
        sessions: {
          '/repos/alpha': [
            { tab: { exitCode: 0, agent: { status: { activity: 'working' } } }, repoPath: '/repos/alpha', cwd: '/repos/alpha' },
          ],
          '/repos/beta': [
            { tab: { exitCode: null, agent: { status: { activity: 'working' } } }, repoPath: '/repos/beta', cwd: '/repos/beta' },
          ],
        },
        runningChats: {
          c2: { cwd: '/repos/beta', waitingApproval: false },
        },
      }),
    ).toBe(false)
  })
})
