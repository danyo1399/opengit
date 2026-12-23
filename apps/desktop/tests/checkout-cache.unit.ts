import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CheckoutSummary } from '@shared/types'
import { describe, expect, it, vi } from 'vitest'
import { CheckoutCache } from '../src/main/checkoutCache'
import { createGitApi } from '../src/main/git'
import { RepoManager } from '../src/main/repos'

function makeCheckout(path: string, changed = 0): CheckoutSummary {
  return {
    path,
    name: path.split('/').pop() ?? path,
    branch: 'main',
    sha: '1'.repeat(40),
    isMain: true,
    locked: false,
    missing: false,
    changed,
    trackedChanged: changed,
    untrackedChanged: 0,
    ignoredUntrackedCount: 0,
    unpushed: 0,
    mergedIntoDefault: true,
    hasMergedCommits: false,
    ahead: 0,
    behind: 0,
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

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Ada',
      GIT_AUTHOR_EMAIL: 'ada@example.com',
      GIT_COMMITTER_NAME: 'Ada',
      GIT_COMMITTER_EMAIL: 'ada@example.com',
    },
  }).trim()
}

describe('CheckoutCache', () => {
  it('deduplicates concurrent in-flight scans across normalized path variants', async () => {
    const pending = deferred<CheckoutSummary[]>()
    const onUpdated = vi.fn()
    const cache = new CheckoutCache({ ttlMs: 1_500, onUpdated })
    const scan = vi.fn(() => pending.promise)

    const p1 = cache.getOrScan('/repos/alpha/.git', 'dist', scan)
    const p2 = cache.getOrScan('/repos/alpha/.git/', 'dist', scan)
    const p3 = cache.getOrScan('/repos/alpha/.git', 'dist', scan, { force: true })

    expect(scan).toHaveBeenCalledTimes(1)
    const value = [makeCheckout('/repos/alpha')]
    pending.resolve(value)

    const results = await Promise.all([p1, p2, p3])
    expect(results).toEqual([value, value, value])
    expect(onUpdated).toHaveBeenCalledTimes(1)
    expect(onUpdated).toHaveBeenCalledWith('/repos/alpha/.git', value)
  })

  it('reuses cached values inside ttlMs and rescans after expiry or force', async () => {
    let clock = 1_000
    const cache = new CheckoutCache({ ttlMs: 1_500, now: () => clock })
    const scan = vi
      .fn()
      .mockResolvedValueOnce([makeCheckout('/repos/alpha', 0)])
      .mockResolvedValueOnce([makeCheckout('/repos/alpha', 1)])
      .mockResolvedValueOnce([makeCheckout('/repos/alpha', 2)])

    expect((await cache.getOrScan('/repos/alpha/.git', 'dist', scan))[0].changed).toBe(0)
    expect(scan).toHaveBeenCalledTimes(1)

    clock += 1_499
    expect((await cache.getOrScan('/repos/alpha/.git', 'dist', scan))[0].changed).toBe(0)
    expect(scan).toHaveBeenCalledTimes(1)

    clock += 1
    expect((await cache.getOrScan('/repos/alpha/.git', 'dist', scan))[0].changed).toBe(1)
    expect(scan).toHaveBeenCalledTimes(2)

    expect((await cache.getOrScan('/repos/alpha/.git', 'dist', scan, { force: true }))[0].changed).toBe(2)
    expect(scan).toHaveBeenCalledTimes(3)
  })

  it('forces a fresh scan on invalidate, invalidateAll, and patternsKey changes', async () => {
    const cache = new CheckoutCache({ ttlMs: 60_000, now: () => 0 })
    const scan = vi
      .fn()
      .mockResolvedValueOnce([makeCheckout('/repos/a', 0)])
      .mockResolvedValueOnce([makeCheckout('/repos/a', 1)])
      .mockResolvedValueOnce([makeCheckout('/repos/a', 2)])
      .mockResolvedValueOnce([makeCheckout('/repos/a', 3)])

    await cache.getOrScan('/repos/a/.git', 'dist', scan)
    expect(scan).toHaveBeenCalledTimes(1)

    cache.invalidate('/repos/a/.git')
    await cache.getOrScan('/repos/a/.git', 'dist', scan)
    expect(scan).toHaveBeenCalledTimes(2)

    cache.invalidateAll()
    await cache.getOrScan('/repos/a/.git', 'dist', scan)
    expect(scan).toHaveBeenCalledTimes(3)

    await cache.getOrScan('/repos/a/.git', 'dist\0build', scan)
    expect(scan).toHaveBeenCalledTimes(4)
  })

  it('does not cache or broadcast stale mid-flight scans and avoids overlapping follow-ups', async () => {
    const first = deferred<CheckoutSummary[]>()
    const second = deferred<CheckoutSummary[]>()
    const onUpdated = vi.fn()
    const cache = new CheckoutCache({ ttlMs: 60_000, now: () => 0, onUpdated })
    const scan = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)

    const p1 = cache.getOrScan('/repos/alpha/.git', 'dist', scan)
    cache.invalidate('/repos/alpha/.git')

    // Post-invalidation callers must wait for first to settle before launching a single fresh scan.
    const p2 = cache.getOrScan('/repos/alpha/.git', 'dist', scan)
    const p3 = cache.getOrScan('/repos/alpha/.git', 'dist', scan)
    expect(scan).toHaveBeenCalledTimes(1)

    const staleVal = [makeCheckout('/repos/alpha', 0)]
    const freshVal = [makeCheckout('/repos/alpha', 5)]
    first.resolve(staleVal)

    await p1
    await Promise.resolve()
    await Promise.resolve()
    expect(scan).toHaveBeenCalledTimes(2)
    expect(onUpdated).not.toHaveBeenCalled()

    second.resolve(freshVal)
    expect(await Promise.all([p2, p3])).toEqual([freshVal, freshVal])
    expect(onUpdated).toHaveBeenCalledTimes(1)
    expect(onUpdated).toHaveBeenCalledWith('/repos/alpha/.git', freshVal)
  })

  it('shares the commonDir cache across linked worktrees and invalidates on setDefaultBranchOverride', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'opengit-checkout-cache-')))
    try {
      const mainDir = join(root, 'main')
      const linkedDir = join(root, 'wt-feature')
      runGit(root, 'init', '-q', '-b', 'main', mainDir)
      runGit(mainDir, 'commit', '--allow-empty', '-qm', 'Initial')
      runGit(mainDir, 'branch', 'develop')
      runGit(mainDir, 'worktree', 'add', '-q', '-b', 'feature', linkedDir)

      const onUpdated = vi.fn()
      const cache = new CheckoutCache({ ttlMs: 60_000, onUpdated })
      const repos = new RepoManager(() => undefined)
      const gitApi = createGitApi({
        repos,
        onProgress: () => undefined,
        checkoutCache: cache,
      })

      const fromMain = await gitApi.checkouts(mainDir)
      const fromLinked = await gitApi.checkouts(linkedDir)
      expect(fromLinked).toBe(fromMain)
      expect(onUpdated).toHaveBeenCalledTimes(1)
      expect(fromMain.find((item) => item.branch === 'feature')?.defaultBranch).toBe('main')

      await gitApi.setDefaultBranchOverride(mainDir, 'develop')
      const afterOverride = await gitApi.checkouts(linkedDir)
      expect(afterOverride).not.toBe(fromMain)
      expect(onUpdated).toHaveBeenCalledTimes(2)
      expect(afterOverride.find((item) => item.branch === 'feature')?.defaultBranch).toBe('develop')

      repos.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
