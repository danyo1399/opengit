import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { findMergedBranches } from '../src/git/cleanup'
import { GitError } from '../src/git/repo'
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
})
