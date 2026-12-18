import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { findMergedBranches, detectNonAncestorMerges } from '../src/git/cleanup'
import { GitError, openRepo } from '../src/git/repo'
import { listWorktrees } from '../src/git/worktree'
import { createTempRepo, type TestRepo } from './helpers'

async function addBareRemote(r: TestRepo, name = 'origin'): Promise<string> {
  const url = path.join(r.dir, '..', `${path.basename(r.dir)}-${name}.git`)
  onTestFinished(() => fs.rm(url, { recursive: true, force: true }))
  await r.git(['init', '-q', '--bare', '-b', 'main', url])
  await r.git(['remote', 'add', name, url])
  return url
}

describe('findMergedBranches', () => {
  it('detects fast-forward, merge-commit, equal-sha, and remote-tracking ancestors while excluding the target itself', async () => {
    const r = await createTempRepo()
    await addBareRemote(r)

    await r.write('base.txt', 'base\n')
    await r.commit('base')

    // Fast-forward / ancestor behind main
    await r.git(['checkout', '-q', '-b', 'ff-merged'])
    await r.write('ff.txt', 'ff\n')
    await r.commit('ff commit')

    // Branch merged via --no-ff
    await r.git(['checkout', '-q', 'main'])
    await r.git(['merge', '--ff-only', 'ff-merged'])

    await r.git(['checkout', '-q', '-b', 'noff-merged'])
    await r.write('noff.txt', 'noff\n')
    await r.commit('noff commit')

    await r.git(['checkout', '-q', 'main'])
    await r.git(['merge', '--no-ff', '-m', 'merge noff-merged', 'noff-merged'])

    // Branch pointing at the exact same SHA as main
    await r.git(['branch', 'same-sha', 'main'])

    // Remote-only merged branch + origin/main
    await r.git(['push', '-q', '-u', 'origin', 'main'])
    await r.git(['push', '-q', 'origin', 'noff-merged:refs/heads/remote-merged'])
    await r.git(['fetch', '-q', 'origin'])

    const result = await findMergedBranches(r.repo, 'main')
    expect(result.target).toBe('main')
    expect(result.targetFullRef).toBe('refs/heads/main')

    const byName = new Map(result.branches.map((b) => [b.name, b]))
    expect(byName.has('main')).toBe(false)

    expect(byName.get('ff-merged')).toMatchObject({
      isLocal: true,
      isRemote: false,
      matchKind: 'ancestor',
      unmergedCommitCount: 0,
      isCurrent: false,
    })
    expect(byName.get('noff-merged')).toMatchObject({
      isLocal: true,
      isRemote: false,
      matchKind: 'ancestor',
      unmergedCommitCount: 0,
    })
    expect(byName.get('same-sha')).toMatchObject({
      isLocal: true,
      isRemote: false,
      matchKind: 'ancestor',
      unmergedCommitCount: 0,
    })
    expect(byName.get('origin/main')).toMatchObject({
      isLocal: false,
      isRemote: true,
      remote: 'origin',
      shortName: 'main',
      matchKind: 'ancestor',
      isTargetCounterpart: true,
    })
    expect(byName.get('origin/remote-merged')).toMatchObject({
      isLocal: false,
      isRemote: true,
      remote: 'origin',
      shortName: 'remote-merged',
      matchKind: 'ancestor',
      unmergedCommitCount: 0,
    })
  })

  it('detects rebased single-commit and multi-commit branches with shifted line numbers via patch-id', async () => {
    const r = await createTempRepo()
    await r.write('shared.txt', 'line 1\nline 2\nline 3\nline 4\nline 5\n')
    await r.commit('base')

    // Feature edits bottom of shared.txt in 2 commits
    await r.git(['checkout', '-q', '-b', 'rebased-single'])
    await r.write('single.txt', 'single change\n')
    await r.commit('single feature')

    await r.git(['checkout', '-q', 'main'])
    await r.git(['checkout', '-q', '-b', 'rebased-multi'])
    await r.write('shared.txt', 'line 1\nline 2\nline 3\nline 4\nline 5\nfeature line 6\n')
    await r.commit('multi part 1')
    await r.write('extra.txt', 'extra file\n')
    await r.commit('multi part 2')

    // Advance main at top of shared.txt (shifts line numbers for rebased-multi)
    await r.git(['checkout', '-q', 'main'])
    await r.write('shared.txt', 'header 0\nline 1\nline 2\nline 3\nline 4\nline 5\n')
    await r.commit('main header')

    // Rebase copies of both branches onto main while keeping original branch tips at old SHAs
    await r.git(['checkout', '-q', '-b', 'tmp-single', 'rebased-single'])
    await r.git(['rebase', 'main'])
    await r.git(['checkout', '-q', 'main'])
    await r.git(['merge', '--ff-only', 'tmp-single'])
    await r.git(['branch', '-D', 'tmp-single'])

    await r.git(['checkout', '-q', '-b', 'tmp-multi', 'rebased-multi'])
    await r.git(['rebase', 'main'])
    await r.git(['checkout', '-q', 'main'])
    await r.git(['merge', '--ff-only', 'tmp-multi'])
    await r.git(['branch', '-D', 'tmp-multi'])

    const result = await findMergedBranches(r.repo, 'main')
    const byName = new Map(result.branches.map((b) => [b.name, b]))

    expect(byName.get('rebased-single')).toMatchObject({
      matchKind: 'patch-id',
      unmergedCommitCount: 1,
    })
    expect(byName.get('rebased-multi')).toMatchObject({
      matchKind: 'patch-id',
      unmergedCommitCount: 2,
    })
  })

  it('detects cherry-picked branches and excludes partially cherry-picked or unmerged branches', async () => {
    const r = await createTempRepo()
    await r.write('base.txt', 'base\n')
    await r.commit('base')

    // Fully cherry-picked branch
    await r.git(['checkout', '-q', '-b', 'cherry-all'])
    await r.write('c1.txt', 'c1\n')
    const c1 = await r.commit('c1')
    await r.write('c2.txt', 'c2\n')
    const c2 = await r.commit('c2')

    // Partially cherry-picked branch
    await r.git(['checkout', '-q', 'main'])
    await r.git(['checkout', '-q', '-b', 'cherry-partial'])
    await r.write('p1.txt', 'p1\n')
    const p1 = await r.commit('p1')
    await r.write('p2.txt', 'p2\n')
    await r.commit('p2 unmerged')

    // Completely unmerged branch
    await r.git(['checkout', '-q', 'main'])
    await r.git(['checkout', '-q', '-b', 'unmerged'])
    await r.write('u1.txt', 'u1\n')
    await r.commit('u1')

    await r.git(['checkout', '-q', 'main'])
    await r.write('main-diverge.txt', 'diverge\n')
    await r.commit('main diverge')
    await r.git(['cherry-pick', c1, c2, p1])

    const result = await findMergedBranches(r.repo, 'main')
    const names = result.branches.map((b) => b.name)
    expect(names).toContain('cherry-all')
    expect(names).not.toContain('cherry-partial')
    expect(names).not.toContain('unmerged')
    expect(result.branches.find((b) => b.name === 'cherry-all')?.matchKind).toBe('patch-id')
  })

  it('detects squash-merged multi-commit branches via combined diff patch-id', async () => {
    const r = await createTempRepo()
    await r.write('base.txt', 'base\n')
    await r.commit('base')

    await r.git(['checkout', '-q', '-b', 'squashed'])
    await r.write('sq1.txt', 'one\n')
    await r.commit('sq 1')
    await r.write('sq2.txt', 'two\n')
    await r.commit('sq 2')

    await r.git(['checkout', '-q', 'main'])
    await r.git(['merge', '--squash', 'squashed'])
    await r.git(['commit', '-m', 'squash merge squashed'])

    const result = await findMergedBranches(r.repo, 'main')
    const squashed = result.branches.find((b) => b.name === 'squashed')
    expect(squashed).toMatchObject({
      matchKind: 'squash',
      unmergedCommitCount: 2,
    })
  })

  it('excludes empty commits not in target and handles binary file commits properly', async () => {
    const r = await createTempRepo()
    await r.write('base.txt', 'base\n')
    await r.commit('base')

    // Empty commit branch (not an ancestor of main)
    await r.git(['checkout', '-q', '-b', 'empty-only'])
    await r.git(['commit', '--allow-empty', '-m', 'empty commit'])

    // Binary commit branch rebased onto main
    await r.git(['checkout', '-q', 'main'])
    await r.git(['checkout', '-q', '-b', 'binary-rebased'])
    await fs.writeFile(path.join(r.dir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, 0xfe, 0xff]))
    await r.git(['add', 'blob.bin'])
    await r.git(['commit', '-m', 'add binary'])

    // Binary commit branch with DIFFERENT binary content in the same path
    await r.git(['checkout', '-q', 'main'])
    await r.git(['checkout', '-q', '-b', 'binary-different'])
    await fs.writeFile(path.join(r.dir, 'blob.bin'), Buffer.from([0x99, 0x88, 0x77, 0x00]))
    await r.git(['add', 'blob.bin'])
    await r.git(['commit', '-m', 'different binary'])

    await r.git(['checkout', '-q', 'main'])
    await r.write('other.txt', 'other\n')
    await r.commit('advance main')
    await r.git(['cherry-pick', 'binary-rebased'])

    const result = await findMergedBranches(r.repo, 'main')
    const byName = new Map(result.branches.map((b) => [b.name, b]))
    expect(byName.has('empty-only')).toBe(false)
    expect(byName.get('binary-rebased')?.matchKind).toBe('patch-id')
    expect(byName.has('binary-different')).toBe(false)
  })

  it('handles orphan/unrelated branches without error and excludes them', async () => {
    const r = await createTempRepo()
    await r.write('base.txt', 'base\n')
    await r.commit('base')

    await r.git(['checkout', '--orphan', 'orphan-branch'])
    await r.git(['rm', '-rf', '--quiet', '.'])
    await r.write('orphan.txt', 'orphan\n')
    await r.commit('orphan root')

    await r.git(['checkout', '-q', 'main'])

    const result = await findMergedBranches(r.repo, 'main')
    expect(result.branches.some((b) => b.name === 'orphan-branch')).toBe(false)
  })

  it('supports remote branch targets, flags current, worktree, default, and counterpart branches, and throws on missing target', async () => {
    const r = await createTempRepo()
    await addBareRemote(r)
    await r.write('base.txt', 'base\n')
    await r.commit('base')

    await r.git(['checkout', '-q', '-b', 'wt-branch'])
    await r.write('wt.txt', 'wt\n')
    await r.commit('wt commit')

    await r.git(['checkout', '-q', 'main'])
    await r.git(['merge', '--ff-only', 'wt-branch'])

    await r.git(['push', '-q', '-u', 'origin', 'main'])
    await r.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])

    // Add a linked worktree for wt-branch
    const wtDir = path.join(r.dir, '..', `${path.basename(r.dir)}-wt`)
    onTestFinished(() => fs.rm(wtDir, { recursive: true, force: true }))
    await r.git(['worktree', 'add', '-q', wtDir, 'wt-branch'])

    // Scan against remote target origin/main
    const remoteTargetResult = await findMergedBranches(r.repo, 'origin/main')
    expect(remoteTargetResult.targetFullRef).toBe('refs/remotes/origin/main')
    const byName = new Map(remoteTargetResult.branches.map((b) => [b.name, b]))

    expect(byName.has('origin/main')).toBe(false)
    expect(byName.get('main')).toMatchObject({
      isCurrent: true,
      isDefaultBranch: true,
      isTargetCounterpart: true,
      matchKind: 'ancestor',
    })
    expect(byName.get('wt-branch')).toMatchObject({
      isCurrent: false,
      worktreeName: path.basename(wtDir),
      matchKind: 'ancestor',
    })
    expect(byName.get('wt-branch')?.worktreePath).toBeTruthy()

    await expect(findMergedBranches(r.repo, 'does-not-exist')).rejects.toBeInstanceOf(GitError)
  })

  it('detects pull-merge branches with content-identical histories and back-merged squash branches', async () => {
    const r = await createTempRepo()
    await addBareRemote(r)

    await r.write('base.txt', 'base\n')
    await r.commit('base')

    // Pull-merge topology: branch has its own commits, main receives patch-id twins,
    // then branch merges main (creating a merge tip whose tree equals main's tree).
    // Use an explicit older timestamp on the branch commits so cherry-pick on main
    // always yields distinct commit SHAs even when both run within the same second.
    await r.git(['checkout', '-q', '-b', 'pull-merged'])
    await r.write('f1.txt', 'feature one\n')
    const f1 = await r.commit('feature 1', '2025-01-01T00:00:01Z')
    await r.write('f2.txt', 'feature two\n')
    const f2 = await r.commit('feature 2', '2025-01-01T00:00:02Z')

    await r.git(['checkout', '-q', 'main'])
    await r.git(['cherry-pick', f1, f2])

    await r.git(['checkout', '-q', 'pull-merged'])
    await r.git(['merge', '--no-edit', 'main'])

    // Squash-merge followed by back-merge of main ("Update branch")
    await r.git(['checkout', '-q', 'main'])
    await r.git(['checkout', '-q', '-b', 'squash-backmerge'])
    await r.write('sq1.txt', 'squash one\n')
    await r.commit('sq 1')
    await r.write('sq2.txt', 'squash two\n')
    await r.commit('sq 2')

    await r.git(['checkout', '-q', 'main'])
    await r.git(['merge', '--squash', 'squash-backmerge'])
    await r.git(['commit', '-m', 'squash-merge squash-backmerge'])

    await r.git(['checkout', '-q', 'squash-backmerge'])
    await r.git(['merge', '--no-edit', 'main'])

    await r.git(['checkout', '-q', 'main'])
    await r.git(['push', '-q', '-u', 'origin', 'main'])
    await r.git(['push', '-q', 'origin', 'pull-merged'])
    await r.git(['fetch', '-q', 'origin'])

    // Case 1: main sits at the merge base (targetCommits.length === 0 for pull-merged & squash-backmerge)
    const atBaseResult = await findMergedBranches(r.repo, 'main')
    const atBaseByName = new Map(atBaseResult.branches.map((b) => [b.name, b]))
    expect(atBaseByName.get('pull-merged')).toMatchObject({
      matchKind: 'patch-id',
      unmergedCommitCount: 0,
    })
    expect(atBaseByName.get('origin/pull-merged')).toMatchObject({
      isRemote: true,
      matchKind: 'patch-id',
      unmergedCommitCount: 0,
    })
    expect(atBaseByName.get('squash-backmerge')).toMatchObject({
      matchKind: 'patch-id',
      unmergedCommitCount: 0,
    })

    // Case 2: main advances past the merge base (targetCommits.length > 0, twins excluded from sha..target)
    await r.write('after.txt', 'later commit on main\n')
    await r.commit('advance main past merge base')

    const advancedResult = await findMergedBranches(r.repo, 'main')
    const advancedByName = new Map(advancedResult.branches.map((b) => [b.name, b]))
    expect(advancedByName.get('pull-merged')).toMatchObject({
      matchKind: 'patch-id',
      unmergedCommitCount: 0,
    })
    expect(advancedByName.get('origin/pull-merged')).toMatchObject({
      isRemote: true,
      matchKind: 'patch-id',
      unmergedCommitCount: 0,
    })
    expect(advancedByName.get('squash-backmerge')).toMatchObject({
      matchKind: 'patch-id',
      unmergedCommitCount: 0,
    })
  })

  it('excludes evil merges, trailing allow-empty commits after a merge, and gitlink-differing merges under diff.ignoreSubmodules', async () => {
    const r = await createTempRepo()
    await r.write('base.txt', 'base\n')
    const c1 = await r.commit('c1')
    await r.write('second.txt', 'second\n')
    const c2 = await r.commit('c2')

    // Track a gitlink entry on main pointing to c1 (commit directly so `git add -A` does not drop the index-only gitlink)
    await r.git(['update-index', '--add', '--cacheinfo', `160000,${c1},sub`])
    await r.git(['commit', '-q', '-m', 'add gitlink'])

    // Evil merge: branch merges main with --no-commit and introduces an unmerged file change
    await r.git(['checkout', '-q', '-b', 'evil-merge'])
    await r.git(['checkout', '-q', 'main'])
    await r.write('main-only.txt', 'main\n')
    await r.commit('main only')

    await r.git(['checkout', '-q', 'evil-merge'])
    await r.git(['merge', '--no-ff', '--no-commit', 'main'])
    await r.write('evil.txt', 'unmerged change in merge commit\n')
    await r.git(['add', 'evil.txt'])
    await r.git(['commit', '-q', '-m', 'evil merge'])

    // Merge tip that differs only in a gitlink pointer, while diff.ignoreSubmodules = all
    await r.git(['checkout', '-q', 'main'])
    await r.git(['checkout', '-q', '-b', 'gitlink-merge', c2])
    await r.git(['update-index', '--add', '--cacheinfo', `160000,${c1},sub`])
    await r.git(['commit', '-q', '-m', 'branch gitlink base'])
    await r.git(['merge', '--no-ff', '--no-commit', 'main'])
    await r.git(['update-index', '--cacheinfo', `160000,${c2},sub`])
    await r.git(['commit', '-q', '-m', 'merge with updated gitlink'])

    // Pull-merge followed by a trailing --allow-empty commit (tip is not a merge commit)
    await r.git(['checkout', '-q', 'main'])
    await r.git(['checkout', '-q', '-b', 'pull-then-empty'])
    await r.write('dup.txt', 'dup\n')
    const dup = await r.commit('dup commit', '2025-01-01T00:00:03Z')
    await r.git(['checkout', '-q', 'main'])
    await r.git(['cherry-pick', dup])
    await r.git(['checkout', '-q', 'pull-then-empty'])
    await r.git(['merge', '--no-edit', 'main'])
    await r.git(['commit', '--allow-empty', '-m', 'trailing empty commit'])

    await r.git(['checkout', '-q', 'main'])
    await r.git(['config', 'diff.ignoreSubmodules', 'all'])

    const result = await findMergedBranches(r.repo, 'main')
    const byName = new Map(result.branches.map((b) => [b.name, b]))
    expect(byName.has('evil-merge')).toBe(false)
    expect(byName.has('gitlink-merge')).toBe(false)
    expect(byName.has('pull-then-empty')).toBe(false)
  })
})

describe('detectNonAncestorMerges', () => {
  it('detects squashed and cherry-picked tips and ignores tips whose commits did not land', async () => {
    const r = await createTempRepo()
    await r.write('base.txt', 'base\n')
    await r.commit('base')

    // A multi-commit branch that will be squash-merged into main.
    await r.git(['checkout', '-q', '-b', 'squashed'])
    await r.write('a.txt', 'a\n')
    await r.commit('squash part 1')
    await r.write('b.txt', 'b\n')
    await r.commit('squash part 2')

    // A single-commit branch whose commit lands on main via cherry-pick.
    await r.git(['checkout', '-q', 'main'])
    await r.git(['checkout', '-q', '-b', 'picked'])
    await r.write('p.txt', 'p\n')
    await r.commit('picked commit')

    // A branch whose commits never land on main.
    await r.git(['checkout', '-q', 'main'])
    await r.git(['checkout', '-q', '-b', 'unmerged'])
    await r.write('u.txt', 'u\n')
    await r.commit('unmerged commit')

    await r.git(['checkout', '-q', 'main'])
    // Land a distinct commit first so the cherry-pick cannot collide with the original commit's SHA.
    await r.write('main-ahead.txt', 'main\n')
    await r.commit('advance main')
    await r.git(['cherry-pick', 'picked'])
    await r.git(['merge', '--squash', 'squashed'])
    await r.commit('Squash squashed')

    const tips = new Map<string, string>()
    for (const name of ['squashed', 'picked', 'unmerged']) {
      const out = await r.git(['rev-parse', name])
      tips.set(name, out.trim())
    }

    const targetSha = await r.git(['rev-parse', 'main'])
    const matches = await detectNonAncestorMerges(r.repo, targetSha.trim(), [
      tips.get('squashed')!,
      tips.get('picked')!,
      tips.get('unmerged')!,
    ])

    expect(matches.get(tips.get('squashed')!)).toEqual({ matchKind: 'squash', unmergedCommitCount: 2 })
    expect(matches.get(tips.get('picked')!)).toEqual({ matchKind: 'patch-id', unmergedCommitCount: 1 })
    expect(matches.has(tips.get('unmerged')!)).toBe(false)
  })

  it('returns an empty map for no tips', async () => {
    const r = await createTempRepo()
    await r.write('base.txt', 'base\n')
    await r.commit('base')
    const targetSha = (await r.git(['rev-parse', 'main'])).trim()
    expect(await detectNonAncestorMerges(r.repo, targetSha, [])).toEqual(new Map())
  })
})

describe('findMergedBranches with default branch override', () => {
  it('marks overridden local and remote default branches as isDefaultBranch while keeping remote HEAD protected', async () => {
    const r = await createTempRepo()
    await addBareRemote(r)
    await r.write('base.txt', 'base\n')
    await r.commit('base')

    await r.git(['checkout', '-q', '-b', 'develop'])
    await r.write('dev.txt', 'dev\n')
    await r.commit('dev commit')

    await r.git(['checkout', '-q', '-b', 'release/1.0'])
    await r.write('rel.txt', 'rel\n')
    await r.commit('release commit')

    await r.git(['push', '-q', '-u', 'origin', 'main'])
    await r.git(['push', '-q', 'origin', 'develop'])
    await r.git(['push', '-q', 'origin', 'release/1.0'])
    await r.git(['remote', 'set-head', 'origin', 'main'])
    await r.git(['config', '--local', 'opengit.defaultBranch', 'develop'])

    const result = await findMergedBranches(r.repo, 'release/1.0')
    const byName = new Map(result.branches.map((b) => [b.name, b]))

    expect(byName.get('develop')?.isDefaultBranch).toBe(true)
    expect(byName.get('origin/develop')?.isDefaultBranch).toBe(true)
    expect(byName.get('main')?.isDefaultBranch).toBe(true)
    expect(byName.get('origin/main')?.isDefaultBranch).toBe(true)
  })
})

describe('findMergedBranches worktree hygiene and metadata', () => {
  it('prunes stale worktree registrations during scan and flags dirty, locked, and main worktrees', async () => {
    const r = await createTempRepo()
    await r.write('base.txt', 'base\n')
    await r.commit('base')

    for (const branch of ['wt-clean', 'wt-dirty', 'wt-locked', 'wt-stale']) {
      await r.git(['branch', branch, 'main'])
    }

    const mkWtPath = (suffix: string) => path.join(r.dir, '..', `${path.basename(r.dir)}-${suffix}`)
    const cleanDir = mkWtPath('clean')
    const dirtyDir = mkWtPath('dirty')
    const lockedDir = mkWtPath('locked')
    const staleDir = mkWtPath('stale')
    onTestFinished(async () => {
      for (const dir of [cleanDir, dirtyDir, lockedDir, staleDir]) {
        await fs.rm(dir, { recursive: true, force: true })
      }
    })

    await r.git(['worktree', 'add', '-q', cleanDir, 'wt-clean'])
    await r.git(['worktree', 'add', '-q', dirtyDir, 'wt-dirty'])
    await r.git(['worktree', 'add', '-q', lockedDir, 'wt-locked'])
    await r.git(['worktree', 'add', '-q', staleDir, 'wt-stale'])

    // Make wt-dirty dirty with an untracked file, lock wt-locked, and delete staleDir manually.
    await fs.writeFile(path.join(dirtyDir, 'wip.txt'), 'uncommitted\n')
    await r.git(['worktree', 'lock', lockedDir])
    await fs.rm(staleDir, { recursive: true, force: true })

    // Scan from the main worktree: stale registration is pruned, clean/dirty/locked metadata is populated.
    const result = await findMergedBranches(r.repo, 'main')
    const byName = new Map(result.branches.map((b) => [b.name, b]))

    expect(byName.get('wt-stale')?.worktreePath).toBeUndefined()
    expect((await listWorktrees(r.repo)).some((wt) => wt.branch === 'wt-stale')).toBe(false)

    expect(byName.get('wt-clean')).toMatchObject({
      worktreeName: path.basename(cleanDir),
    })
    expect(byName.get('wt-clean')?.worktreeDirty).toBeUndefined()
    expect(byName.get('wt-clean')?.worktreeLocked).toBeUndefined()
    expect(byName.get('wt-clean')?.worktreeIsMain).toBeUndefined()

    expect(byName.get('wt-dirty')).toMatchObject({
      worktreeName: path.basename(dirtyDir),
      worktreeDirty: true,
    })

    expect(byName.get('wt-locked')).toMatchObject({
      worktreeName: path.basename(lockedDir),
      worktreeLocked: true,
    })

    // Scanning from inside a linked worktree flags the main worktree's checked-out branch with worktreeIsMain.
    const linkedRepo = await openRepo(cleanDir)
    expect(linkedRepo).not.toBeNull()
    const fromLinked = await findMergedBranches(linkedRepo!, 'wt-clean')
    const linkedByName = new Map(fromLinked.branches.map((b) => [b.name, b]))
    expect(linkedByName.get('main')).toMatchObject({
      worktreeIsMain: true,
    })
  })
})
