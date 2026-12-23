import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onGitCommand, type GitCommandRecord } from '@opengit/core/git'
import { DEFAULT_IGNORED_ARTIFACT_PATTERNS } from '@shared/worktreeStatus'
import { afterEach, describe, expect, it } from 'vitest'
import { CheckoutScanMemo } from '../src/main/checkoutCache'
import { createGitApi } from '../src/main/git'
import { RepoManager } from '../src/main/repos'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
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

function subcommandOf(args: readonly string[]): string {
  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === '-C' || arg === '-c' || arg === '--git-dir' || arg === '--work-tree') {
      i += 2
      continue
    }
    if (arg.startsWith('-')) {
      i += 1
      continue
    }
    return arg
  }
  return ''
}

async function captureGitCommands<T>(fn: () => Promise<T>): Promise<{ result: T; commands: GitCommandRecord[] }> {
  const commands: GitCommandRecord[] = []
  onGitCommand((record) => commands.push(record))
  try {
    const result = await fn()
    return { result, commands }
  } finally {
    onGitCommand(null)
  }
}

afterEach(() => {
  onGitCommand(null)
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('CheckoutScanMemo', () => {
  it('enforces bounded eviction for SHA caches without clearing all entries', () => {
    const memo = new CheckoutScanMemo({
      ancestor: 2,
      firstParent: 2,
      nonAncestorMerge: 2,
      unpushedCount: 2,
      reflogFile: 2,
    })

    memo.setAncestor('/repo/.git/', 't1', 's1', true)
    memo.setAncestor('/repo/.git', 't2', 's2', false)
    // Shared normalized key hits.
    expect(memo.getAncestor('/repo/.git', 't1', 's1')).toBe(true)
    expect(memo.getAncestor('/repo/.git/', 't2', 's2')).toBe(false)

    // Inserting a third evicts only the oldest entry (t1/s1).
    memo.setAncestor('/repo/.git', 't3', 's3', true)
    expect(memo.getAncestor('/repo/.git', 't1', 's1')).toBeUndefined()
    expect(memo.getAncestor('/repo/.git', 't2', 's2')).toBe(false)
    expect(memo.getAncestor('/repo/.git', 't3', 's3')).toBe(true)

    memo.setFirstParent('/repo/.git', 't1', 's1', true)
    memo.setFirstParent('/repo/.git', 't2', 's2', false)
    memo.setFirstParent('/repo/.git', 't3', 's3', true)
    expect(memo.getFirstParent('/repo/.git', 't1', 's1')).toBeUndefined()
    expect(memo.getFirstParent('/repo/.git', 't2', 's2')).toBe(false)

    memo.setNonAncestorMerge('/repo/.git', 't1', 's1', 2)
    memo.setNonAncestorMerge('/repo/.git', 't2', 's2', null)
    memo.setNonAncestorMerge('/repo/.git', 't3', 's3', 1)
    expect(memo.getNonAncestorMerge('/repo/.git', 't1', 's1')).toBeUndefined()
    expect(memo.getNonAncestorMerge('/repo/.git', 't2', 's2')).toBeNull()
    expect(memo.getNonAncestorMerge('/repo/.git', 't3', 's3')).toBe(1)

    memo.setUnpushedCount('/repo/.git', 'b1', 's1', 3)
    memo.setUnpushedCount('/repo/.git', 'b2', 's2', 0)
    memo.setUnpushedCount('/repo/.git', 'b3', 's3', 1)
    expect(memo.getUnpushedCount('/repo/.git', 'b1', 's1')).toBeUndefined()
    expect(memo.getUnpushedCount('/repo/.git', 'b2', 's2')).toBe(0)
  })

  it('invalidates cached reflog entries when any stat field changes or deleted', () => {
    const memo = new CheckoutScanMemo()
    const baseStat = { ino: 10n, size: 120n, mtimeNs: 1000n, ctimeNs: 1000n }
    const entries = [{ sha: 'a'.repeat(40), subject: 'commit: test' }]

    memo.setReflog('/repo/.git/logs/refs/heads/main', 200, baseStat, entries)
    expect(memo.getReflog('/repo/.git/logs/refs/heads/main/', 200, baseStat)).toEqual(entries)
    expect(memo.getReflog('/repo/.git/logs/refs/heads/main', 50, baseStat)).toBeUndefined()
    expect(memo.getReflog('/repo/.git/logs/refs/heads/main', 200, { ...baseStat, size: 121n })).toBeUndefined()
    expect(memo.getReflog('/repo/.git/logs/refs/heads/main', 200, { ...baseStat, ino: 11n })).toBeUndefined()
    expect(memo.getReflog('/repo/.git/logs/refs/heads/main', 200, { ...baseStat, mtimeNs: 1001n })).toBeUndefined()
    expect(memo.getReflog('/repo/.git/logs/refs/heads/main', 200, { ...baseStat, ctimeNs: 1001n })).toBeUndefined()

    memo.deleteReflog('/repo/.git/logs/refs/heads/main', 200)
    expect(memo.getReflog('/repo/.git/logs/refs/heads/main', 200, baseStat)).toBeUndefined()
  })
})

describe('batched git.checkouts scans', () => {
  it('batches cold scans and hits SHA/stat caches on repeat and cross-worktree scans', async () => {
    const root = makeTempDir('opengit-checkout-batch-')
    const remoteDir = join(root, 'remote.git')
    const mainDir = join(root, 'repo')
    const wtDirty = join(root, 'wt-dirty')
    const wtUnmerged = join(root, 'wt-unmerged')
    const wtSettled = join(root, 'wt-settled')
    const wtMerged = join(root, 'wt-merged')
    const wtFf = join(root, 'wt-ff')
    const wtSquashed = join(root, 'wt-squashed')
    const wtDetached = join(root, 'wt-detached')
    const wtMissing = join(root, 'wt-missing')

    mkdirSync(remoteDir, { recursive: true })
    runGit(remoteDir, 'init', '--bare', '-b', 'main')
    runGit(root, 'clone', remoteDir, mainDir)
    runGit(mainDir, 'checkout', '-b', 'main')
    writeFileSync(join(mainDir, 'README.md'), 'init\n')
    runGit(mainDir, 'add', 'README.md')
    runGit(mainDir, 'commit', '-m', 'Initial commit')
    runGit(mainDir, 'push', '-u', 'origin', 'main')
    runGit(remoteDir, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    runGit(mainDir, 'fetch', 'origin')
    runGit(mainDir, 'remote', 'set-head', 'origin', 'main')

    // 1. Dirty + unpushed (no upstream)
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-dirty', wtDirty)
    writeFileSync(join(wtDirty, 'dirty.txt'), 'd\n')
    runGit(wtDirty, 'add', 'dirty.txt')
    runGit(wtDirty, 'commit', '-m', 'Dirty commit')
    writeFileSync(join(wtDirty, 'untracked.txt'), 'u\n')

    // 2. Pushed unmerged
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-unmerged', wtUnmerged)
    writeFileSync(join(wtUnmerged, 'unmerged.txt'), 'u\n')
    runGit(wtUnmerged, 'add', 'unmerged.txt')
    runGit(wtUnmerged, 'commit', '-m', 'Unmerged commit')
    runGit(wtUnmerged, 'push', '-u', 'origin', 'feat-unmerged')

    // 3. Settled at main tip
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-settled', wtSettled)

    // 4. Merged via --no-ff
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-merged', wtMerged)
    writeFileSync(join(wtMerged, 'merged.txt'), 'm\n')
    runGit(wtMerged, 'add', 'merged.txt')
    runGit(wtMerged, 'commit', '-m', 'Merged commit')
    runGit(mainDir, 'merge', '--no-ff', 'feat-merged', '-m', 'Merge feat-merged')

    // 5. Merged via --ff-only
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-ff', wtFf)
    writeFileSync(join(wtFf, 'ff.txt'), 'ff\n')
    runGit(wtFf, 'add', 'ff.txt')
    runGit(wtFf, 'commit', '-m', 'FF commit')
    runGit(mainDir, 'merge', '--ff-only', 'feat-ff')

    // 6. Squash-merged
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-squashed', wtSquashed)
    writeFileSync(join(wtSquashed, 'sq1.txt'), '1\n')
    runGit(wtSquashed, 'add', 'sq1.txt')
    runGit(wtSquashed, 'commit', '-m', 'Squash part 1')
    writeFileSync(join(wtSquashed, 'sq2.txt'), '2\n')
    runGit(wtSquashed, 'add', 'sq2.txt')
    runGit(wtSquashed, 'commit', '-m', 'Squash part 2')
    runGit(mainDir, 'merge', '--squash', 'feat-squashed')
    runGit(mainDir, 'commit', '-m', 'Squash feat-squashed')

    // 7. Detached HEAD at main tip
    runGit(mainDir, 'worktree', 'add', '--detach', wtDetached, 'main')

    // 8. Deleted/missing worktree
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-missing', wtMissing)
    rmSync(wtMissing, { recursive: true, force: true })

    const existingWorktreeCount = 8 // main + 7 existing linked worktrees
    const totalWorktrees = 9

    const repos = new RepoManager(() => undefined)
    const gitApi = createGitApi({
      repos,
      onProgress: () => undefined,
      getIgnoredArtifactPatterns: async () => [...DEFAULT_IGNORED_ARTIFACT_PATTERNS],
    })

    // Warm RepoManager handle so we measure only scanCheckouts subprocesses.
    await repos.get(mainDir)

    const cold = await captureGitCommands(() => gitApi.checkouts(mainDir))
    expect(cold.result).toHaveLength(totalWorktrees)

    const coldSubcommands = cold.commands.map((cmd) => subcommandOf(cmd.args))
    expect(coldSubcommands.filter((s) => s === 'rev-parse')).toHaveLength(0)
    expect(coldSubcommands.filter((s) => s === 'remote')).toHaveLength(0)
    expect(coldSubcommands.filter((s) => s === 'symbolic-ref')).toHaveLength(0)
    expect(coldSubcommands.filter((s) => s === 'log')).toHaveLength(0)
    expect(coldSubcommands.filter((s) => s === 'status')).toHaveLength(existingWorktreeCount)
    // Materially fewer than the old ~15 * N subprocesses.
    expect(cold.commands.length).toBeLessThan(totalWorktrees * 4)

    const byName = new Map(cold.result.map((item) => [item.name, item]))
    expect(byName.get('wt-missing')).toMatchObject({ missing: true, sha: '', mergedIntoDefault: true, hasMergedCommits: false })
    expect('branch' in byName.get('wt-missing')!).toBe(false)
    expect('changes' in byName.get('wt-missing')!).toBe(false)
    expect(byName.get('wt-dirty')).toMatchObject({
      branch: 'feat-dirty',
      unpushed: 1,
      untrackedChanged: 1,
      mergedIntoDefault: false,
      hasMergedCommits: false,
    })
    expect(byName.get('wt-unmerged')).toMatchObject({
      branch: 'feat-unmerged',
      unpushed: 0,
      mergedIntoDefault: false,
      hasMergedCommits: false,
    })
    expect(byName.get('wt-merged')).toMatchObject({ branch: 'feat-merged', mergedIntoDefault: true, hasMergedCommits: true, unpushed: 0 })
    expect(byName.get('wt-ff')).toMatchObject({ branch: 'feat-ff', mergedIntoDefault: true, hasMergedCommits: true, unpushed: 0 })
    expect(byName.get('wt-squashed')).toMatchObject({ branch: 'feat-squashed', mergedIntoDefault: true, hasMergedCommits: true, unpushed: 0 })
    expect(byName.get('wt-detached')?.branch).toBeUndefined()
    expect(byName.get('wt-detached')).toMatchObject({ mergedIntoDefault: true, hasMergedCommits: false })

    // Repeat scan with ttlMs: 0 (no CheckoutCache hit) spawns strictly 3 + existingWorktreeCount commands.
    const repeat = await captureGitCommands(() => gitApi.checkouts(mainDir))
    expect(repeat.result).toEqual(cold.result)
    expect(repeat.commands).toHaveLength(3 + existingWorktreeCount)
    const repeatSubs = repeat.commands.map((cmd) => subcommandOf(cmd.args)).sort()
    expect(repeatSubs.filter((s) => s === 'worktree')).toHaveLength(1)
    expect(repeatSubs.filter((s) => s === 'for-each-ref')).toHaveLength(1)
    expect(repeatSubs.filter((s) => s === 'config')).toHaveLength(1)
    expect(repeatSubs.filter((s) => s === 'status')).toHaveLength(existingWorktreeCount)

    // Cross-worktree scan shares the commonDir-keyed SHA memo.
    await repos.get(wtDirty)
    const fromLinked = await captureGitCommands(() => gitApi.checkouts(wtDirty))
    expect(fromLinked.result).toEqual(cold.result)
    expect(fromLinked.commands).toHaveLength(3 + existingWorktreeCount)

    // Mutations invalidate only changed worktrees' SHA entries while untouched ones stay cached.
    writeFileSync(join(wtDirty, 'second.txt'), '2\n')
    runGit(wtDirty, 'add', 'second.txt')
    runGit(wtDirty, 'commit', '-m', 'Second dirty commit')
    const afterCommit = await captureGitCommands(() => gitApi.checkouts(mainDir))
    const dirtyAfter = afterCommit.result.find((item) => item.name === 'wt-dirty')!
    expect(dirtyAfter.unpushed).toBe(2)
    expect(dirtyAfter.mergedIntoDefault).toBe(false)
    // Only the new commit on wt-dirty should trigger extra commands, still far below cold scan.
    expect(afterCommit.commands.length).toBeLessThan(cold.commands.length)

    // Resetting feat-dirty back to main clears unpushed count.
    runGit(wtDirty, 'reset', '--hard', 'main')
    const afterReset = await gitApi.checkouts(mainDir)
    expect(afterReset.find((item) => item.name === 'wt-dirty')).toMatchObject({
      unpushed: 0,
      mergedIntoDefault: true,
      hasMergedCommits: false,
    })

    // Editing an untracked file reflects immediately with zero extra ancestry/reflog commands.
    writeFileSync(join(wtSettled, 'new-note.txt'), 'note\n')
    const afterUntracked = await captureGitCommands(() => gitApi.checkouts(mainDir))
    expect(afterUntracked.result.find((item) => item.name === 'wt-settled')?.untrackedChanged).toBe(1)
    expect(afterUntracked.commands).toHaveLength(3 + existingWorktreeCount)

    // Changing opengit.defaultBranch override re-resolves accurately.
    runGit(mainDir, 'config', '--local', 'opengit.defaultBranch', 'feat-unmerged')
    const afterOverride = await gitApi.checkouts(mainDir)
    expect(afterOverride.find((item) => item.name === 'wt-unmerged')).toMatchObject({
      defaultBranch: 'feat-unmerged',
      mergedIntoDefault: true,
      hasMergedCommits: false,
    })

    repos.close()
  }, 20_000)

  it('resolves non-origin remotes using upstream tracking remote and alphabetical fallback without git remote', async () => {
    const root = makeTempDir('opengit-checkout-remotes-')
    const alphaDir = join(root, 'alpha.git')
    const zebraDir = join(root, 'zebra.git')
    const mainDir = join(root, 'repo')

    mkdirSync(alphaDir, { recursive: true })
    mkdirSync(zebraDir, { recursive: true })
    runGit(alphaDir, 'init', '--bare', '-b', 'main')
    runGit(zebraDir, 'init', '--bare', '-b', 'develop')

    runGit(root, 'init', '-b', 'develop', mainDir)
    writeFileSync(join(mainDir, 'a.txt'), 'a\n')
    runGit(mainDir, 'add', 'a.txt')
    runGit(mainDir, 'commit', '-m', 'init')
    runGit(mainDir, 'remote', 'add', 'alpha', alphaDir)
    runGit(mainDir, 'remote', 'add', 'zebra', zebraDir)
    runGit(mainDir, 'push', '-u', 'zebra', 'develop')
    runGit(mainDir, 'remote', 'set-head', 'zebra', 'develop')

    const repos = new RepoManager(() => undefined)
    const gitApi = createGitApi({ repos, onProgress: () => undefined })
    await repos.get(mainDir)

    const withUpstream = await captureGitCommands(() => gitApi.checkouts(mainDir))
    expect(withUpstream.result[0].defaultBranch).toBe('develop')
    expect(withUpstream.commands.map((c) => subcommandOf(c.args))).not.toContain('remote')

    // Removing upstream falls back alphabetically to alpha (which has no refs -> local develop/main worktree branch).
    runGit(mainDir, 'branch', '--unset-upstream', 'develop')
    runGit(mainDir, 'checkout', '-b', 'main')
    runGit(mainDir, 'push', '-u', 'alpha', 'main')
    runGit(mainDir, 'branch', '--unset-upstream', 'main')
    runGit(mainDir, 'remote', 'set-head', 'alpha', 'main')

    const alphabetical = await captureGitCommands(() => gitApi.checkouts(mainDir))
    expect(alphabetical.result[0].defaultBranch).toBe('main')
    expect(alphabetical.commands.map((c) => subcommandOf(c.args))).not.toContain('remote')

    repos.close()
  }, 15_000)

  it('handles slash branch reflogs, large reflogs (>64 KiB tail), and missing reflog files', async () => {
    const root = makeTempDir('opengit-checkout-reflog-')
    const mainDir = join(root, 'repo')
    const wtSlash = join(root, 'wt-slash')
    const wtNoReflog = join(root, 'wt-no-reflog')

    runGit(root, 'init', '-b', 'main', mainDir)
    writeFileSync(join(mainDir, 'base.txt'), 'base\n')
    runGit(mainDir, 'add', 'base.txt')
    runGit(mainDir, 'commit', '-m', 'base')

    // Branch with slashes whose commit was fast-forwarded onto main.
    runGit(mainDir, 'worktree', 'add', '-b', 'feat/nested/topic', wtSlash)
    writeFileSync(join(wtSlash, 'slash.txt'), 'slash\n')
    runGit(wtSlash, 'add', 'slash.txt')
    runGit(wtSlash, 'commit', '-m', 'slash commit')
    runGit(mainDir, 'merge', '--ff-only', 'feat/nested/topic')

    // Branch whose reflog file is missing (ENOENT).
    runGit(mainDir, 'worktree', 'add', '-b', 'feat-no-reflog', wtNoReflog)
    const commonDir = runGit(mainDir, 'rev-parse', '--git-common-dir')
    const resolvedCommonDir = commonDir.startsWith('/') ? commonDir : join(mainDir, commonDir)
    rmSync(join(resolvedCommonDir, 'logs', 'refs', 'heads', 'feat-no-reflog'), { force: true })

    // Grow main's reflog well past 64 KiB using realistic ~190-byte lines so the trailing 64 KiB holds >= 200 entries.
    const mainReflogPath = join(resolvedCommonDir, 'logs', 'refs', 'heads', 'main')
    const mainSha = runGit(mainDir, 'rev-parse', 'HEAD')
    const fillerLine = `${mainSha} ${mainSha} Ada <ada@example.com> 1700000000 +0000\tcommit: ${'x'.repeat(60)}\n`
    const fillerCount = 420 // ~78 KiB
    // Append the merge entry at the very end so it lives inside the trailing 64 KiB window.
    writeFileSync(
      mainReflogPath,
      fillerLine.repeat(fillerCount) +
        `${mainSha} ${mainSha} Ada <ada@example.com> 1700000001 +0000\tmerge feat/nested/topic: Fast-forward\n`,
    )

    const repos = new RepoManager(() => undefined)
    const gitApi = createGitApi({ repos, onProgress: () => undefined })
    await repos.get(mainDir)

    const { result, commands } = await captureGitCommands(() => gitApi.checkouts(mainDir))
    const byBranch = new Map(result.map((item) => [item.branch, item]))
    expect(byBranch.get('feat/nested/topic')).toMatchObject({ mergedIntoDefault: true, hasMergedCommits: true })
    expect(byBranch.get('feat-no-reflog')).toMatchObject({ mergedIntoDefault: true, hasMergedCommits: false })
    expect(commands.map((cmd) => subcommandOf(cmd.args))).not.toContain('log')

    repos.close()
  }, 15_000)
})
