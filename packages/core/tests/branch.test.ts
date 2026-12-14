import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import {
  CheckoutConflictError,
  canFastForward,
  checkout,
  createBranch,
  deleteBranch,
  fastForward,
  getBranchBase,
  getDefaultBranch,
  getDefaultBranchOverride,
  moveBranch,
  renameBranch,
  setDefaultBranchOverride,
  setUpstream,
} from '../src/git/branch'
import { openRepo } from '../src/git/repo'
import { GitError } from '../src/git/repo'
import { createRepoTemplate, type RepoTemplate, type TestRepo } from './helpers'

/** Trimmed git output, for comparisons. */
const out = (r: TestRepo, args: string[]): Promise<string> => r.git(args).then((text) => text.trimEnd())

const head = (r: TestRepo): Promise<string> => out(r, ['rev-parse', 'HEAD'])

const currentBranch = (r: TestRepo): Promise<string> => out(r, ['symbolic-ref', '--short', 'HEAD'])

/**
 * `main` and `feature` both moved away from the first commit, and they changed
 * `a.txt` differently, so merging or switching with a dirty `a.txt` conflicts.
 */
let fixtureTemplate: RepoTemplate | null = null

beforeAll(async () => {
  fixtureTemplate = await createRepoTemplate(async (r) => {
    await r.write('a.txt', 'line1\nline2\nline3\n')
    await r.write('keep.txt', 'keep\n')
    await r.commit('first')
    await r.git(['checkout', '-q', '-b', 'feature'])
    await r.write('a.txt', 'feature change\n')
    await r.write('b.txt', 'feature only\n')
    await r.commit('feature work')
    await r.git(['checkout', '-q', 'main'])
    await r.write('a.txt', 'main change\n')
    await r.commit('main work')
    await r.git(['branch', 'behind', 'main~1'])
  })
})

afterAll(async () => {
  await fixtureTemplate?.cleanup()
  fixtureTemplate = null
})

async function fixture(): Promise<TestRepo> {
  return fixtureTemplate!.clone()
}

const firstCommit = (r: TestRepo): Promise<string> => out(r, ['rev-parse', 'main~1'])

/** A bare sibling repository added as a remote, with both branches pushed. No network involved. */
async function addRemote(r: TestRepo, name = 'origin'): Promise<string> {
  const url = path.join(r.dir, '..', `${path.basename(r.dir)}-${name}.git`)
  onTestFinished(() => fs.rm(url, { recursive: true, force: true }))
  await r.git(['init', '-q', '--bare', '-b', 'main', url])
  await r.git(['remote', 'add', name, url])
  // `remote-only` has no local branch, for creating one from it.
  await r.git(['push', '-q', name, 'main', 'feature', 'behind:refs/heads/remote-only'])
  return url
}

const localBranches = (r: TestRepo): Promise<string[]> =>
  r.git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).then((text) => text.split('\n').filter(Boolean))

describe('createBranch', () => {
  it('creates a branch at HEAD and reports it', async () => {
    const r = await fixture()
    const branch = await createBranch(r.repo, 'topic')
    expect(branch).toEqual({
      name: 'topic',
      shortName: 'topic',
      sha: await head(r),
      isLocal: true,
      isRemote: false,
      isCurrent: false,
      ahead: 0,
      behind: 0,
      gone: false,
    })
    expect(await out(r, ['rev-parse', 'refs/heads/topic'])).toBe(await head(r))
    expect(await currentBranch(r)).toBe('main')
  })

  it('starts the branch at the given commit', async () => {
    const r = await fixture()
    const branch = await createBranch(r.repo, 'old', { sha: await firstCommit(r) })
    expect(branch.sha).toBe(await firstCommit(r))
    expect(await r.read('a.txt')).toBe('main change\n')
  })

  it('checks the new branch out', async () => {
    const r = await fixture()
    const branch = await createBranch(r.repo, 'topic', { checkout: true, sha: await firstCommit(r) })
    expect(branch.isCurrent).toBe(true)
    expect(await currentBranch(r)).toBe('topic')
    expect(await r.read('a.txt')).toBe('line1\nline2\nline3\n')
    expect(await out(r, ['status', '--porcelain'])).toBe('')
  })

  it('sets the upstream and reports the tracking state', async () => {
    const r = await fixture()
    await addRemote(r)
    const branch = await createBranch(r.repo, 'tracked', { track: 'origin/feature' })
    expect(branch).toMatchObject({
      sha: await head(r),
      upstream: 'origin/feature',
      upstreamRemote: 'origin',
      upstreamBranch: 'feature',
      ahead: 1,
      behind: 1,
      gone: false,
    })
    expect(await out(r, ['config', 'branch.tracked.remote'])).toBe('origin')
    expect(await out(r, ['config', 'branch.tracked.merge'])).toBe('refs/heads/feature')
  })

  it('reports ahead and behind against the upstream', async () => {
    const r = await fixture()
    await addRemote(r)
    const branch = await createBranch(r.repo, 'tracking', { sha: 'main~1', track: 'origin/main' })
    expect(branch).toMatchObject({ upstream: 'origin/main', ahead: 0, behind: 1 })
    expect(await out(r, ['rev-parse', '--abbrev-ref', 'tracking@{upstream}'])).toBe('origin/main')
  })

  it('rejects invalid names without creating anything', async () => {
    const r = await fixture()
    const before = await localBranches(r)
    for (const name of ['', 'bad..name', '-dash', 'with space', 'main^{}', 'ends.lock']) {
      await expect(createBranch(r.repo, name)).rejects.toBeInstanceOf(GitError)
      await expect(createBranch(r.repo, name)).rejects.toThrow(/not a valid branch name/)
    }
    expect(await localBranches(r)).toEqual(before)
  })

  it('rejects an existing name instead of moving it', async () => {
    const r = await fixture()
    const sha = await out(r, ['rev-parse', 'refs/heads/feature'])
    await expect(createBranch(r.repo, 'feature', { sha: await head(r) })).rejects.toBeInstanceOf(GitError)
    await expect(createBranch(r.repo, 'feature')).rejects.toThrow(/already exists/)
    expect(await out(r, ['rev-parse', 'refs/heads/feature'])).toBe(sha)
  })

  it('checks the branch out and sets its upstream in one call', async () => {
    const r = await fixture()
    await addRemote(r)
    const branch = await createBranch(r.repo, 'local-copy', { checkout: true, sha: 'origin/remote-only', track: 'origin/remote-only' })
    expect(branch).toMatchObject({ isCurrent: true, upstream: 'origin/remote-only', upstreamRemote: 'origin', upstreamBranch: 'remote-only', ahead: 0, behind: 0 })
    expect(await currentBranch(r)).toBe('local-copy')
  })

  it('carries local changes along when checking out', async () => {
    const r = await fixture()
    await r.write('keep.txt', 'uncommitted\n')
    await createBranch(r.repo, 'topic', { checkout: true })
    expect(await currentBranch(r)).toBe('topic')
    expect(await r.read('keep.txt')).toBe('uncommitted\n')
  })

  it('throws CheckoutConflictError instead of creating a branch that would lose changes', async () => {
    const r = await fixture()
    await r.write('a.txt', 'uncommitted\n')
    const error: unknown = await createBranch(r.repo, 'topic', { checkout: true, sha: await firstCommit(r) }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CheckoutConflictError)
    expect(await currentBranch(r)).toBe('main')
    expect(await localBranches(r)).not.toContain('topic')
    expect(await r.read('a.txt')).toBe('uncommitted\n')
  })
})

describe('renameBranch', () => {
  it('renames a branch', async () => {
    const r = await fixture()
    const sha = await out(r, ['rev-parse', 'refs/heads/feature'])
    await renameBranch(r.repo, 'feature', 'renamed')
    expect(await localBranches(r)).toEqual(['behind', 'main', 'renamed'])
    expect(await out(r, ['rev-parse', 'refs/heads/renamed'])).toBe(sha)
  })

  it('renames the checked-out branch and takes HEAD with it', async () => {
    const r = await fixture()
    const sha = await head(r)
    await renameBranch(r.repo, 'main', 'trunk')
    expect(await currentBranch(r)).toBe('trunk')
    expect(await head(r)).toBe(sha)
  })

  it('rejects an invalid or taken new name and keeps the old one', async () => {
    const r = await fixture()
    for (const newName of ['bad..name', 'feature', '-dash']) {
      await expect(renameBranch(r.repo, 'behind', newName)).rejects.toBeInstanceOf(GitError)
    }
    expect(await localBranches(r)).toEqual(['behind', 'feature', 'main'])
  })

  it('rejects an unknown branch', async () => {
    const r = await fixture()
    await expect(renameBranch(r.repo, 'nope', 'whatever')).rejects.toBeInstanceOf(GitError)
  })
})

describe('deleteBranch', () => {
  it('deletes a merged branch', async () => {
    const r = await fixture()
    await deleteBranch(r.repo, 'behind')
    expect(await localBranches(r)).toEqual(['feature', 'main'])
  })

  it('refuses an unmerged branch unless forced', async () => {
    const r = await fixture()
    await expect(deleteBranch(r.repo, 'feature')).rejects.toBeInstanceOf(GitError)
    await expect(deleteBranch(r.repo, 'feature')).rejects.toThrow(/not fully merged/)
    expect(await localBranches(r)).toContain('feature')

    await deleteBranch(r.repo, 'feature', { force: true })
    expect(await localBranches(r)).toEqual(['behind', 'main'])
  })

  it('refuses to delete the checked-out branch and leaves HEAD alone', async () => {
    const r = await fixture()
    const before = await head(r)
    await expect(deleteBranch(r.repo, 'main', { force: true })).rejects.toBeInstanceOf(GitError)
    await expect(deleteBranch(r.repo, 'main', { force: true })).rejects.toThrow(/cannot delete branch 'main'/)
    expect(await currentBranch(r)).toBe('main')
    expect(await head(r)).toBe(before)
  })

  it('refuses to delete a branch checked out in another worktree', async () => {
    const r = await fixture()
    const worktree = path.join(r.dir, '..', `${path.basename(r.dir)}-wt`)
    onTestFinished(() => fs.rm(worktree, { recursive: true, force: true }))
    await r.git(['worktree', 'add', '-q', worktree, 'feature'])
    await expect(deleteBranch(r.repo, 'feature', { force: true })).rejects.toBeInstanceOf(GitError)
    expect(await localBranches(r)).toContain('feature')
  })

  it('rejects an unknown branch', async () => {
    const r = await fixture()
    await expect(deleteBranch(r.repo, 'nope')).rejects.toBeInstanceOf(GitError)
  })

  it('deletes a branch on the remote and keeps the local one', async () => {
    const r = await fixture()
    const url = await addRemote(r)
    const remoteBranches = async (): Promise<string[]> =>
      (await r.git(['--git-dir', url, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split('\n').filter(Boolean).sort()
    expect(await remoteBranches()).toEqual(['feature', 'main', 'remote-only'])
    const localSha = await out(r, ['rev-parse', 'refs/heads/feature'])

    await deleteBranch(r.repo, 'feature', { remote: 'origin' })
    expect(await remoteBranches()).toEqual(['main', 'remote-only'])
    expect(await out(r, ['rev-parse', 'refs/heads/feature'])).toBe(localSha)
    // git drops the remote-tracking ref along with the remote branch.
    expect(await r.git(['rev-parse', '-q', '--verify', 'refs/remotes/origin/feature']).catch(() => '')).toBe('')
  })

  it('rejects a remote that does not exist', async () => {
    const r = await fixture()
    await expect(deleteBranch(r.repo, 'feature', { remote: 'nope' })).rejects.toBeInstanceOf(GitError)
    expect(await localBranches(r)).toContain('feature')
  })
})

describe('checkout', () => {
  it('switches to a branch and returns the new head', async () => {
    const r = await fixture()
    expect(await checkout(r.repo, { ref: 'feature' })).toEqual({ type: 'branch', name: 'feature', sha: await out(r, ['rev-parse', 'feature']) })
    expect(await currentBranch(r)).toBe('feature')
    expect(await r.read('a.txt')).toBe('feature change\n')
    expect(await r.read('b.txt')).toBe('feature only\n')
  })

  it('detaches at a commit, also with detach on a branch', async () => {
    const r = await fixture()
    const feature = await out(r, ['rev-parse', 'feature'])
    expect(await checkout(r.repo, { ref: feature })).toEqual({ type: 'detached', sha: feature })
    expect(await r.git(['symbolic-ref', '-q', 'HEAD']).catch(() => '')).toBe('')
    expect(await head(r)).toBe(feature)

    expect(await checkout(r.repo, { ref: 'main', detach: true })).toEqual({ type: 'detached', sha: await out(r, ['rev-parse', 'main']) })
  })

  it('rejects with CheckoutConflictError when local changes would be lost', async () => {
    const r = await fixture()
    await r.write('a.txt', 'uncommitted\n')
    const error: unknown = await checkout(r.repo, { ref: 'feature' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CheckoutConflictError)
    expect(error).toBeInstanceOf(GitError)
    expect((error as Error).name).toBe('CheckoutConflictError')
    expect((error as Error).message).toMatch(/would be overwritten by checkout/)
    expect((error as GitError).exitCode).toBe(1)
    expect(await currentBranch(r)).toBe('main')
    expect(await r.read('a.txt')).toBe('uncommitted\n')
  })

  it('throws the same error when an untracked file would be overwritten', async () => {
    const r = await fixture()
    await r.write('b.txt', 'mine\n')
    await expect(checkout(r.repo, { ref: 'feature' })).rejects.toBeInstanceOf(CheckoutConflictError)
    expect(await currentBranch(r)).toBe('main')
    expect(await r.read('b.txt')).toBe('mine\n')
  })

  it('throws the same error for a checked-out branch another worktree holds', async () => {
    const r = await fixture()
    const worktree = path.join(r.dir, '..', `${path.basename(r.dir)}-wt`)
    onTestFinished(() => fs.rm(worktree, { recursive: true, force: true }))
    await r.git(['worktree', 'add', '-q', worktree, 'feature'])
    await expect(checkout(r.repo, { ref: 'feature' })).rejects.toThrow(/already used by worktree|already checked out/)
  })

  it('discards local changes with force', async () => {
    const r = await fixture()
    await r.write('a.txt', 'uncommitted\n')
    await checkout(r.repo, { ref: 'feature', force: true })
    expect(await currentBranch(r)).toBe('feature')
    expect(await r.read('a.txt')).toBe('feature change\n')
  })

  it('carries local changes that nothing conflicts with', async () => {
    const r = await fixture()
    await r.write('keep.txt', 'uncommitted\n')
    await checkout(r.repo, { ref: 'feature' })
    expect(await r.read('keep.txt')).toBe('uncommitted\n')
    expect(await out(r, ['stash', 'list'])).toBe('')
  })

  it('lets autostash win over force, so that nothing is discarded', async () => {
    const r = await fixture()
    await r.git(['branch', 'same', 'main'])
    await r.write('a.txt', 'uncommitted\n')
    await checkout(r.repo, { ref: 'same', force: true, autostash: true })
    expect(await currentBranch(r)).toBe('same')
    expect(await r.read('a.txt')).toBe('uncommitted\n')
    expect(await out(r, ['stash', 'list'])).toBe('')
  })

  it('stashes local changes, switches, and puts them back with autostash', async () => {
    const r = await fixture()
    // A branch at the same commit: the stash reapplies without conflicts.
    await r.git(['branch', 'same', 'main'])
    const main = await head(r)
    await r.write('a.txt', 'uncommitted\n')
    expect(await checkout(r.repo, { ref: 'same', autostash: true })).toEqual({ type: 'branch', name: 'same', sha: main })
    expect(await r.read('a.txt')).toBe('uncommitted\n')
    expect(await out(r, ['stash', 'list'])).toBe('')
    expect(await out(r, ['status', '--porcelain'])).toBe(' M a.txt')
  })

  it('autostash carries untracked files that the target does not have', async () => {
    const r = await fixture()
    await r.write('untracked.txt', 'mine\n')
    await checkout(r.repo, { ref: 'feature', autostash: true })
    expect(await r.read('untracked.txt')).toBe('mine\n')
    expect(await out(r, ['stash', 'list'])).toBe('')
  })

  it('keeps an untracked file that collides with the target in the stash', async () => {
    const r = await fixture()
    await r.write('b.txt', 'mine\n')
    const result = await checkout(r.repo, { ref: 'feature', autostash: true })
    expect(result).toMatchObject({ type: 'branch', name: 'feature', stashKept: true })
    expect(result.stashConflicts).toBeUndefined()
    expect(await currentBranch(r)).toBe('feature')
    expect(await r.read('b.txt')).toBe('feature only\n')
    expect(await out(r, ['stash', 'list'])).toContain('autostash')
    expect(await out(r, ['show', 'stash@{0}^3:b.txt'])).toBe('mine')
  })

  it('keeps an ignored file that the target tracks in the stash', async () => {
    const r = await fixture()
    // The target adds a file that main ignores, so checkout would overwrite it silently.
    await r.git(['checkout', '-q', '-b', 'tracks-ignored'])
    await r.write('secret.txt', 'target\n')
    await r.git(['add', 'secret.txt'])
    await r.commit('track the secret')
    await r.git(['checkout', '-q', 'main'])
    await r.write('.gitignore', 'secret.txt\n')
    await r.commit('ignore the secret')
    await r.write('secret.txt', 'mine\n')

    await checkout(r.repo, { ref: 'tracks-ignored', autostash: true })
    expect(await currentBranch(r)).toBe('tracks-ignored')
    expect(await r.read('secret.txt')).toBe('target\n')
    expect(await out(r, ['stash', 'list'])).toContain('autostash')
    expect(await out(r, ['show', 'stash@{0}^3:secret.txt'])).toBe('mine')
  })

  it('leaves ignored files that the target does not track where they are', async () => {
    const r = await fixture()
    await r.write('.gitignore', '*.log\n')
    await r.commit('ignore logs')
    await r.write('debug.log', 'mine\n')

    await checkout(r.repo, { ref: 'feature', autostash: true })
    expect(await currentBranch(r)).toBe('feature')
    expect(await r.read('debug.log')).toBe('mine\n')
    expect(await out(r, ['stash', 'list'])).toBe('')
  })

  it('keeps the stash when the changes cannot be reapplied without conflicts', async () => {
    const r = await fixture()
    await r.write('a.txt', 'uncommitted\n')
    expect(await checkout(r.repo, { ref: 'feature', autostash: true })).toMatchObject({
      type: 'branch',
      name: 'feature',
      stashKept: true,
      stashConflicts: ['a.txt'],
    })
    expect(await currentBranch(r)).toBe('feature')
    expect(await r.read('a.txt')).toContain('<<<<<<<')
    expect(await out(r, ['status', '--porcelain'])).toBe('UU a.txt')
    expect(await out(r, ['stash', 'list'])).toContain('autostash')
  })

  it('keeps pre-existing stashes intact when dropping a clean autostash', async () => {
    const r = await fixture()
    await r.git(['branch', 'same', 'main'])
    await r.write('keep.txt', 'existing stash\n')
    await r.git(['stash', 'push', '-m', 'existing'])
    await r.write('a.txt', 'uncommitted\n')
    const result = await checkout(r.repo, { ref: 'same', autostash: true })
    expect(result.stashKept).toBeUndefined()
    expect(await r.read('a.txt')).toBe('uncommitted\n')
    expect(await out(r, ['stash', 'list'])).toBe('stash@{0}: On main: existing')
  })

  it('puts the changes back when the checkout itself fails', async () => {
    const r = await fixture()
    await r.write('a.txt', 'uncommitted\n')
    await expect(checkout(r.repo, { ref: 'no-such-branch', autostash: true })).rejects.toBeInstanceOf(GitError)
    expect(await currentBranch(r)).toBe('main')
    expect(await r.read('a.txt')).toBe('uncommitted\n')
    expect(await out(r, ['stash', 'list'])).toBe('')
  })

  it('creates a local branch from a remote branch with createLocal', async () => {
    const r = await fixture()
    await addRemote(r)
    const headNow = await checkout(r.repo, { ref: 'origin/remote-only', createLocal: true })
    expect(headNow).toEqual({ type: 'branch', name: 'remote-only', sha: await firstCommit(r) })
    expect(await out(r, ['rev-parse', '--abbrev-ref', 'remote-only@{upstream}'])).toBe('origin/remote-only')
    expect(await localBranches(r)).toContain('remote-only')
  })

  it('only switches when createLocal is given for something that is not a remote branch', async () => {
    const r = await fixture()
    await addRemote(r)
    await checkout(r.repo, { ref: 'feature', createLocal: true })
    expect(await currentBranch(r)).toBe('feature')
    expect(await out(r, ['config', '--get', 'branch.feature.remote']).catch(() => '')).toBe('')

    // The local name is taken: git refuses rather than detaching or reusing it.
    await expect(checkout(r.repo, { ref: 'origin/feature', createLocal: true })).rejects.toBeInstanceOf(GitError)
    expect(await currentBranch(r)).toBe('feature')
  })

  it('ignores createLocal together with detach', async () => {
    const r = await fixture()
    await addRemote(r)
    const tracked = await out(r, ['rev-parse', 'refs/remotes/origin/feature'])
    expect(await checkout(r.repo, { ref: 'origin/feature', detach: true, createLocal: true })).toEqual({ type: 'detached', sha: tracked })
    expect(await localBranches(r)).not.toContain('origin/feature')
  })

  it('detaches at a remote branch without createLocal', async () => {
    const r = await fixture()
    await addRemote(r)
    expect(await checkout(r.repo, { ref: 'origin/feature' })).toEqual({ type: 'detached', sha: await out(r, ['rev-parse', 'refs/remotes/origin/feature']) })
  })

  it('rejects an unknown ref with a GitError that is not a conflict', async () => {
    const r = await fixture()
    const error: unknown = await checkout(r.repo, { ref: 'nope' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GitError)
    expect(error).not.toBeInstanceOf(CheckoutConflictError)
    expect(await currentBranch(r)).toBe('main')
  })

  it('returns the current head for the branch that is already checked out', async () => {
    const r = await fixture()
    expect(await checkout(r.repo, { ref: 'main' })).toEqual({ type: 'branch', name: 'main', sha: await head(r) })
  })

  it('refuses to switch while the index still has conflicts', async () => {
    const r = await fixture()
    await r.git(['merge', 'feature']).catch(() => '')
    await expect(checkout(r.repo, { ref: 'behind' })).rejects.toBeInstanceOf(GitError)
    await expect(checkout(r.repo, { ref: 'behind' })).rejects.toThrow(/resolve your current index first/)
    expect(await currentBranch(r)).toBe('main')
  })
})

describe('setUpstream', () => {
  it('sets the upstream of a branch', async () => {
    const r = await fixture()
    await addRemote(r)
    await setUpstream(r.repo, 'feature', 'origin/main')
    expect(await out(r, ['config', 'branch.feature.remote'])).toBe('origin')
    expect(await out(r, ['config', 'branch.feature.merge'])).toBe('refs/heads/main')
    expect(await out(r, ['rev-parse', '--abbrev-ref', 'feature@{upstream}'])).toBe('origin/main')
  })

  it('tracks a local branch when given one', async () => {
    const r = await fixture()
    await setUpstream(r.repo, 'feature', 'main')
    expect(await out(r, ['rev-parse', '--abbrev-ref', 'feature@{upstream}'])).toBe('main')
    const branch = await createBranch(r.repo, 'copy', { sha: await firstCommit(r), track: 'main' })
    expect(branch).toMatchObject({ upstream: 'main', upstreamBranch: 'main', ahead: 0, behind: 1 })
    expect(branch.upstreamRemote).toBeUndefined()
  })

  it('unsets the upstream', async () => {
    const r = await fixture()
    await addRemote(r)
    await setUpstream(r.repo, 'feature', 'origin/feature')
    await setUpstream(r.repo, 'feature', null)
    expect(await r.git(['config', '--get', 'branch.feature.remote']).catch(() => '')).toBe('')
    expect(await r.git(['config', '--get', 'branch.feature.merge']).catch(() => '')).toBe('')
  })

  it('rejects an unknown upstream or branch, and unsetting what is not set', async () => {
    const r = await fixture()
    await expect(setUpstream(r.repo, 'feature', 'origin/nope')).rejects.toBeInstanceOf(GitError)
    await expect(setUpstream(r.repo, 'nope', 'main')).rejects.toBeInstanceOf(GitError)
    await expect(setUpstream(r.repo, 'feature', null)).rejects.toBeInstanceOf(GitError)
  })
})

describe('moveBranch', () => {
  it('moves another branch without touching HEAD or the working tree', async () => {
    const r = await fixture()
    const main = await head(r)
    await r.write('keep.txt', 'uncommitted\n')
    await moveBranch(r.repo, 'feature', await firstCommit(r), 'hard')
    expect(await out(r, ['rev-parse', 'refs/heads/feature'])).toBe(await firstCommit(r))
    expect(await head(r)).toBe(main)
    expect(await r.read('keep.txt')).toBe('uncommitted\n')
    expect(await out(r, ['rev-parse', 'refs/heads/behind'])).toBe(await firstCommit(r))
  })

  it('resets the current branch softly: HEAD moves, index and working tree stay', async () => {
    const r = await fixture()
    const first = await firstCommit(r)
    await r.write('new.txt', 'staged before\n')
    await r.git(['add', 'new.txt'])
    await moveBranch(r.repo, 'main', first, 'soft')
    expect(await head(r)).toBe(first)
    expect(await currentBranch(r)).toBe('main')
    // What the undone commit changed is now a staged change, next to what was staged before.
    expect(await out(r, ['status', '--porcelain'])).toBe('M  a.txt\nA  new.txt')
    expect(await r.read('a.txt')).toBe('main change\n')
    expect(await r.read('keep.txt')).toBe('keep\n')
  })

  it('resets the current branch mixed: the working tree stays, the index does not', async () => {
    const r = await fixture()
    const first = await firstCommit(r)
    await r.write('new.txt', 'staged before\n')
    await r.git(['add', 'new.txt'])
    await moveBranch(r.repo, 'main', first, 'mixed')
    expect(await head(r)).toBe(first)
    expect(await out(r, ['status', '--porcelain'])).toBe(' M a.txt\n?? new.txt')
    expect(await r.read('a.txt')).toBe('main change\n')
  })

  it('resets the current branch hard: the working tree follows', async () => {
    const r = await fixture()
    const first = await firstCommit(r)
    await r.write('keep.txt', 'uncommitted\n')
    await moveBranch(r.repo, 'main', first, 'hard')
    expect(await head(r)).toBe(first)
    expect(await r.read('a.txt')).toBe('line1\nline2\nline3\n')
    expect(await r.read('keep.txt')).toBe('keep\n')
    expect(await out(r, ['status', '--porcelain'])).toBe('')
  })

  it('points at the commit behind an annotated tag, not at the tag object', async () => {
    const r = await fixture()
    await r.git(['tag', '-a', '-m', 'release', 'v1', 'main~1'])
    await moveBranch(r.repo, 'feature', 'v1', 'soft')
    expect(await out(r, ['rev-parse', 'refs/heads/feature'])).toBe(await firstCommit(r))
    expect(await out(r, ['cat-file', '-t', 'refs/heads/feature'])).toBe('commit')
  })

  it('moves a branch that is checked out in another worktree', async () => {
    const r = await fixture()
    const worktree = path.join(r.dir, '..', `${path.basename(r.dir)}-wt`)
    onTestFinished(() => fs.rm(worktree, { recursive: true, force: true }))
    await r.git(['worktree', 'add', '-q', worktree, 'feature'])
    await moveBranch(r.repo, 'feature', 'main~1', 'hard')
    expect(await out(r, ['rev-parse', 'refs/heads/feature'])).toBe(await firstCommit(r))
    expect(await fs.readFile(path.join(worktree, 'a.txt'), 'utf8')).toBe('feature change\n')
  })

  it('rejects an unknown target or branch without creating the branch', async () => {
    const r = await fixture()
    const feature = await out(r, ['rev-parse', 'refs/heads/feature'])
    await expect(moveBranch(r.repo, 'feature', 'nope', 'soft')).rejects.toBeInstanceOf(GitError)
    await expect(moveBranch(r.repo, 'nope', 'main', 'soft')).rejects.toBeInstanceOf(GitError)
    await expect(moveBranch(r.repo, 'nope', 'main', 'soft')).rejects.toThrow(/No such branch: nope/)
    expect(await localBranches(r)).toEqual(['behind', 'feature', 'main'])
    expect(await out(r, ['rev-parse', 'refs/heads/feature'])).toBe(feature)
  })
})

describe('canFastForward', () => {
  it('is true only when the branch tip is an ancestor of the target', async () => {
    const r = await fixture()
    expect(await canFastForward(r.repo, 'behind', 'main')).toBe(true)
    expect(await canFastForward(r.repo, 'main', 'main')).toBe(true)
    expect(await canFastForward(r.repo, 'feature', 'main')).toBe(false)
    expect(await canFastForward(r.repo, 'main', 'feature')).toBe(false)
  })

  it('rejects an unknown ref', async () => {
    const r = await fixture()
    await expect(canFastForward(r.repo, 'main', 'nope')).rejects.toBeInstanceOf(GitError)
    await expect(canFastForward(r.repo, 'nope', 'main')).rejects.toBeInstanceOf(GitError)
  })
})

describe('fastForward', () => {
  it('moves the ref of a branch that is not checked out', async () => {
    const r = await fixture()
    await r.write('keep.txt', 'uncommitted\n')
    await expect(fastForward(r.repo, 'behind', 'main')).resolves.toBe(true)
    expect(await out(r, ['rev-parse', 'refs/heads/behind'])).toBe(await head(r))
    expect(await r.read('keep.txt')).toBe('uncommitted\n')
    expect(await out(r, ['reflog', 'show', '-n', '1', '--format=%gs', 'refs/heads/behind'])).toBe('merge main: Fast-forward')
  })

  it('takes the working tree along for the checked-out branch', async () => {
    const r = await fixture()
    const main = await head(r)
    await r.git(['checkout', '-q', 'behind'])
    expect(await r.read('a.txt')).toBe('line1\nline2\nline3\n')
    await expect(fastForward(r.repo, 'behind', 'main')).resolves.toBe(true)
    expect(await currentBranch(r)).toBe('behind')
    expect(await head(r)).toBe(main)
    expect(await r.read('a.txt')).toBe('main change\n')
    expect(await out(r, ['status', '--porcelain'])).toBe('')
  })

  it('returns false for a diverged branch and changes nothing', async () => {
    const r = await fixture()
    await r.git(['checkout', '-q', 'feature'])
    const feature = await head(r)
    await expect(fastForward(r.repo, 'feature', 'main')).resolves.toBe(false)
    expect(await head(r)).toBe(feature)
    expect(await r.read('a.txt')).toBe('feature change\n')
  })

  it('returns true and does nothing when there is nothing to move', async () => {
    const r = await fixture()
    const feature = await out(r, ['rev-parse', 'refs/heads/feature'])
    await expect(fastForward(r.repo, 'feature', 'feature')).resolves.toBe(true)
    expect(await out(r, ['rev-parse', 'refs/heads/feature'])).toBe(feature)
    expect(await out(r, ['reflog', 'show', '-n', '1', '--format=%gs', 'refs/heads/feature'])).not.toContain('Fast-forward')
  })

  it('rejects a fast-forward that would overwrite local changes', async () => {
    const r = await fixture()
    await r.git(['checkout', '-q', 'behind'])
    await r.write('a.txt', 'uncommitted\n')
    await expect(fastForward(r.repo, 'behind', 'main')).rejects.toBeInstanceOf(GitError)
    expect(await head(r)).toBe(await firstCommit(r))
    expect(await r.read('a.txt')).toBe('uncommitted\n')
  })

  it('rejects an unknown ref', async () => {
    const r = await fixture()
    await expect(fastForward(r.repo, 'behind', 'nope')).rejects.toBeInstanceOf(GitError)
  })
})

describe('getDefaultBranch', () => {
  it('reads the remote HEAD', async () => {
    const r = await fixture()
    await addRemote(r)
    await r.git(['remote', 'set-head', 'origin', 'feature'])
    expect(await getDefaultBranch(r.repo, 'origin')).toBe('feature')
    await r.git(['remote', 'set-head', 'origin', 'main'])
    expect(await getDefaultBranch(r.repo, 'origin')).toBe('main')
  })

  it('is null when the remote HEAD is not a symbolic ref', async () => {
    const r = await fixture()
    await addRemote(r)
    // An old clone may hold a plain ref there: the branch name is not recoverable from it.
    await r.git(['update-ref', '--no-deref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'])
    expect(await r.git(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']).catch(() => '')).toBe('')
    expect(await getDefaultBranch(r.repo, 'origin')).toBeNull()
  })

  it('is null when the remote has no HEAD ref or does not exist', async () => {
    const r = await fixture()
    await addRemote(r)
    expect(await getDefaultBranch(r.repo, 'origin')).toBeNull()
    expect(await getDefaultBranch(r.repo, 'nope')).toBeNull()
  })
})

describe('getBranchBase', () => {
  it('resolves the local base branch from reflog in a local-only repository', async () => {
    const r = await fixture()
    expect(await getBranchBase(r.repo, 'feature')).toBe('refs/heads/main')
  })

  it('prefers the remote tracking ref of the base branch when available', async () => {
    const r = await fixture()
    await addRemote(r)
    await r.git(['branch', '--set-upstream-to=origin/main', 'main'])
    expect(await getBranchBase(r.repo, 'feature')).toBe('refs/remotes/origin/main')
  })

  it('resolves an explicit base branch passed to checkout -b', async () => {
    const r = await fixture()
    await addRemote(r)
    await r.git(['checkout', '-q', '-b', 'child-local', 'feature'])
    expect(await getBranchBase(r.repo, 'child-local')).toBe('refs/heads/feature')

    await r.git(['checkout', '-q', '-b', 'child-remote', 'origin/feature'])
    expect(await getBranchBase(r.repo, 'child-remote')).toBe('refs/remotes/origin/feature')
  })

  it('handles branch names containing regex metacharacters', async () => {
    const r = await fixture()
    await r.git(['checkout', '-q', '-b', 'release/1.0+rc1'])
    expect(await getBranchBase(r.repo, 'release/1.0+rc1')).toBe('refs/heads/main')
  })

  it('falls back to the remote default branch when reflog has no creation entry', async () => {
    const r = await fixture()
    await addRemote(r)
    await r.git(['remote', 'set-head', 'origin', 'feature'])
    await r.git(['checkout', '-q', '-b', 'no-reflog', 'main'])
    await r.git(['reflog', 'expire', '--expire=now', '--all'])
    expect(await getBranchBase(r.repo, 'no-reflog')).toBe('refs/remotes/origin/feature')

    await r.git(['remote', 'set-head', 'origin', '-d'])
    expect(await getBranchBase(r.repo, 'no-reflog')).toBe('refs/remotes/origin/main')
  })

  it('returns null on main in a local-only repository with no remote', async () => {
    const r = await fixture()
    expect(await getBranchBase(r.repo, 'main')).toBeNull()
  })

  it('prefers the configured default branch override over remote HEAD and main/master', async () => {
    const r = await fixture()
    await addRemote(r)
    await r.git(['remote', 'set-head', 'origin', 'main'])
    await r.git(['checkout', '-q', '-b', 'develop', 'main'])
    await r.write('dev.txt', 'dev\n')
    await r.commit('dev commit')
    await r.git(['push', '-q', 'origin', 'develop'])
    await r.git(['checkout', '-q', '-b', 'no-reflog', 'main'])
    await r.git(['reflog', 'expire', '--expire=now', '--all'])

    await setDefaultBranchOverride(r.repo, 'develop')
    expect(await getBranchBase(r.repo, 'no-reflog')).toBe('refs/remotes/origin/develop')

    // Local-only override branch works when no remote-tracking copy exists, and skips selfRef.
    await r.git(['checkout', '-q', '-b', 'local-only-int', 'main'])
    await r.git(['reflog', 'expire', '--expire=now', '--all'])
    await setDefaultBranchOverride(r.repo, 'local-only-int')
    expect(await getBranchBase(r.repo, 'no-reflog')).toBe('refs/heads/local-only-int')
    expect(await getBranchBase(r.repo, 'local-only-int')).toBe('refs/remotes/origin/main')

    // Stale override silently falls back to origin/HEAD.
    await setDefaultBranchOverride(r.repo, 'deleted-branch')
    expect(await getBranchBase(r.repo, 'no-reflog')).toBe('refs/remotes/origin/main')
  })
})

describe('default branch override', () => {
  it('reads, normalizes, shares across worktrees, and clears without modifying remote HEAD', async () => {
    const r = await fixture()
    await addRemote(r)
    await r.git(['remote', 'set-head', 'origin', 'main'])

    expect(await getDefaultBranchOverride(r.repo)).toBeNull()

    await setDefaultBranchOverride(r.repo, '  refs/heads/release/2.0  ')
    expect(await getDefaultBranchOverride(r.repo)).toBe('release/2.0')
    expect((await r.git(['config', '--local', '--get', 'opengit.defaultBranch'])).trim()).toBe('release/2.0')
    expect(await getDefaultBranch(r.repo, 'origin')).toBe('main')

    const wtDir = path.join(r.dir, '..', `${path.basename(r.dir)}-wt`)
    onTestFinished(() => fs.rm(wtDir, { recursive: true, force: true }))
    await r.git(['worktree', 'add', '-q', '-b', 'wt-branch', wtDir])
    const wtRepo = await openRepo(wtDir)
    expect(wtRepo).not.toBeNull()
    expect(await getDefaultBranchOverride(wtRepo!)).toBe('release/2.0')

    await setDefaultBranchOverride(wtRepo!, null)
    expect(await getDefaultBranchOverride(r.repo)).toBeNull()
    expect(await getDefaultBranch(r.repo, 'origin')).toBe('main')
  })

  it('rejects invalid ref names on write and returns null silently for empty or invalid stored config', async () => {
    const r = await fixture()

    for (const invalid of ['HEAD', '-bad', 'a..b', 'a b', '@', 'refs/heads/']) {
      await expect(setDefaultBranchOverride(r.repo, invalid)).rejects.toBeInstanceOf(GitError)
    }

    await r.git(['config', '--local', 'opengit.defaultBranch', '   '])
    expect(await getDefaultBranchOverride(r.repo)).toBeNull()

    await r.git(['config', '--local', 'opengit.defaultBranch', 'a..b'])
    expect(await getDefaultBranchOverride(r.repo)).toBeNull()

    await r.git(['config', '--local', 'opengit.defaultBranch', 'HEAD'])
    expect(await getDefaultBranchOverride(r.repo)).toBeNull()

    // Whitespace clears the override.
    await setDefaultBranchOverride(r.repo, 'develop')
    await setDefaultBranchOverride(r.repo, '   ')
    expect(await getDefaultBranchOverride(r.repo)).toBeNull()
  })
})
