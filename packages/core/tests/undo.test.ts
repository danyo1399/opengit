import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { GitError } from '../src/git/repo'
import { applyWorktreeBackup, createWorktreeBackup, restoreRefs, snapshotRefs } from '../src/git/undo'
import { createRepoTemplate, createTempRepo, type RepoTemplate, type TestRepo } from './helpers'

/** Trimmed git output, for comparisons. */
const out = (r: TestRepo, args: string[]): Promise<string> => r.git(args).then((text) => text.trimEnd())

const head = (r: TestRepo): Promise<string> => out(r, ['rev-parse', 'HEAD'])

/** Every ref the undo concerns, by full name, read straight from git. */
async function refs(r: TestRepo): Promise<Record<string, string>> {
  const listing = await out(r, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/remotes', 'refs/tags', 'refs/stash'])
  return Object.fromEntries(listing.split('\n').filter(Boolean).map((line) => line.split(' ')))
}

const status = (r: TestRepo): Promise<string> => out(r, ['status', '--porcelain', '--untracked-files=all'])

let fixtureTemplate: RepoTemplate | null = null

beforeAll(async () => {
  fixtureTemplate = await createRepoTemplate(async (r) => {
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    await r.write('a.txt', 'two\n')
    await r.commit('second')
    await r.git(['branch', 'feature'])
    await r.git(['tag', 'v1'])
  })
})

afterAll(async () => {
  await fixtureTemplate?.cleanup()
  fixtureTemplate = null
})

async function fixture(): Promise<TestRepo> {
  return fixtureTemplate!.clone()
}

/** A bare sibling repository added as `origin`, with both branches pushed. No network involved. */
async function addRemote(r: TestRepo): Promise<string> {
  const url = path.join(r.dir, '..', `${path.basename(r.dir)}-remote.git`)
  onTestFinished(() => fs.rm(url, { recursive: true, force: true }))
  await r.git(['init', '-q', '--bare', url])
  await r.git(['remote', 'add', 'origin', url])
  await r.git(['push', '-q', 'origin', 'main', 'feature'])
  return url
}

describe('snapshotRefs', () => {
  it('records HEAD and every branch, remote-tracking ref, tag and the stash', async () => {
    const r = await fixture()
    await addRemote(r)
    await r.write('a.txt', 'to be stashed\n')
    await r.git(['stash', '-q'])
    const snapshot = await snapshotRefs(r.repo)
    expect(snapshot.head).toEqual({ type: 'branch', name: 'main', sha: await head(r) })
    expect(snapshot.refs).toEqual(await refs(r))
    expect(Object.keys(snapshot.refs).sort()).toEqual([
      'refs/heads/feature',
      'refs/heads/main',
      'refs/remotes/origin/feature',
      'refs/remotes/origin/main',
      'refs/stash',
      'refs/tags/v1',
    ])
    expect(snapshot.timestamp).toBeGreaterThan(Date.now() - 60_000)
    expect(snapshot.timestamp).toBeLessThanOrEqual(Date.now())
  })

  it('records an unborn HEAD', async () => {
    const r = await createTempRepo()
    const snapshot = await snapshotRefs(r.repo)
    expect(snapshot.head).toEqual({ type: 'unborn', name: 'main' })
    expect(snapshot.refs).toEqual({})
  })

  it('records a detached HEAD', async () => {
    const r = await fixture()
    const first = await out(r, ['rev-parse', 'HEAD~1'])
    await r.git(['checkout', '-q', '--detach', first])
    const snapshot = await snapshotRefs(r.repo)
    expect(snapshot.head).toEqual({ type: 'detached', sha: first })
  })

  it('records the tag object of an annotated tag', async () => {
    const r = await fixture()
    await r.git(['tag', '-a', '-m', 'release', 'v2'])
    const snapshot = await snapshotRefs(r.repo)
    expect(snapshot.refs['refs/tags/v2']).toBe(await out(r, ['rev-parse', 'refs/tags/v2']))
    expect(await out(r, ['cat-file', '-t', snapshot.refs['refs/tags/v2']])).toBe('tag')
  })

  it('does not touch anything', async () => {
    const r = await fixture()
    await r.write('a.txt', 'uncommitted\n')
    const before = await status(r)
    await snapshotRefs(r.repo)
    expect(await status(r)).toBe(before)
  })
})

describe('restoreRefs', () => {
  it('moves back every ref that moved', async () => {
    const r = await fixture()
    const snapshot = await snapshotRefs(r.repo)
    await r.write('a.txt', 'third\n')
    await r.commit('third')
    await r.git(['checkout', '-q', 'feature'])
    await r.write('a.txt', 'feature work\n')
    await r.commit('feature work')
    await r.git(['tag', '-f', 'v1'])
    await r.git(['checkout', '-q', 'main'])
    expect(await refs(r)).not.toEqual(snapshot.refs)

    await restoreRefs(r.repo, snapshot)
    expect(await refs(r)).toEqual(snapshot.refs)
    expect(await head(r)).toBe(snapshot.head.type === 'branch' ? snapshot.head.sha : '')
    expect(await out(r, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/main')
    // Like `git reset --soft`, the index and working tree still hold the undone commit's content.
    expect(await r.read('a.txt')).toBe('third\n')
    expect(await status(r)).toBe('M  a.txt')
    expect(await out(r, ['reflog', 'show', '-n', '1', '--format=%gs', 'refs/heads/main'])).toContain('undo')
  })

  it('deletes branches and tags created since the snapshot, but never touches the stash', async () => {
    const r = await fixture()
    const snapshot = await snapshotRefs(r.repo)
    await r.git(['branch', 'late-branch', 'main~1'])
    await r.git(['tag', 'late-tag'])
    await r.write('a.txt', 'to be stashed\n')
    await r.git(['stash', '-q'])
    expect(Object.keys(await refs(r))).toHaveLength(6)

    await restoreRefs(r.repo, snapshot)
    // The stash is a reflog: restoring its old tip would duplicate entries, and deleting a
    // newer one would destroy work saved after the snapshot. The UI undoes stash actions itself.
    const withoutStash = (all: Record<string, string>): Record<string, string> => {
      const { 'refs/stash': _stash, ...rest } = all
      return rest
    }
    expect(withoutStash(await refs(r))).toEqual(withoutStash(snapshot.refs))
    expect(await out(r, ['stash', 'list'])).toMatch(/^stash@\{0\}: WIP on/)
  })

  it('leaves refs outside the four namespaces alone', async () => {
    const r = await fixture()
    const snapshot = await snapshotRefs(r.repo)
    const sha = await head(r)
    await r.git(['update-ref', 'refs/custom/thing', sha])
    await r.git(['update-ref', 'refs/notes/commits', sha])
    await restoreRefs(r.repo, snapshot)
    expect(await out(r, ['rev-parse', 'refs/custom/thing'])).toBe(sha)
    expect(await out(r, ['rev-parse', 'refs/notes/commits'])).toBe(sha)
  })

  it('does nothing when nothing moved', async () => {
    const r = await fixture()
    const snapshot = await snapshotRefs(r.repo)
    await restoreRefs(r.repo, snapshot)
    await restoreRefs(r.repo, snapshot, { restoreHead: true })
    expect(await refs(r)).toEqual(snapshot.refs)
  })

  it('changes nothing when one ref cannot be restored', async () => {
    const r = await fixture()
    await r.git(['branch', 'topic', 'main'])
    const snapshot = await snapshotRefs(r.repo)
    // `topic` can only come back as a file, which `topic/sub` now forbids.
    await r.git(['branch', '-D', 'topic'])
    await r.git(['branch', 'topic/sub', 'main'])
    const sub = await out(r, ['rev-parse', 'refs/heads/topic/sub'])
    await r.write('a.txt', 'third\n')
    await r.commit('third')
    const movedHead = await head(r)

    await expect(restoreRefs(r.repo, snapshot)).rejects.toBeInstanceOf(GitError)
    // The transaction was abandoned as a whole: main was not moved back either.
    expect(await head(r)).toBe(movedHead)
    expect(await out(r, ['rev-parse', 'refs/heads/topic/sub'])).toBe(sub)
    expect(await out(r, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/main')
  })

  it('restores everything once the obstacle is gone', async () => {
    const r = await fixture()
    await r.git(['branch', 'topic', 'main'])
    const snapshot = await snapshotRefs(r.repo)
    await r.git(['branch', '-D', 'topic'])
    await r.git(['branch', 'topic/sub', 'main'])
    await expect(restoreRefs(r.repo, snapshot)).rejects.toBeInstanceOf(GitError)
    await r.git(['branch', '-D', 'topic/sub'])

    await restoreRefs(r.repo, snapshot)
    expect(await refs(r)).toEqual(snapshot.refs)
  })

  it('moves the checked-out branch back like git reset --soft: index and working tree are not touched', async () => {
    const r = await fixture()
    const snapshot = await snapshotRefs(r.repo)
    await r.write('a.txt', 'third\n')
    await r.commit('third')
    await r.write('a.txt', 'uncommitted\n')
    await r.write('untracked.txt', 'new\n')
    await restoreRefs(r.repo, snapshot, { restoreHead: true })
    expect(await head(r)).toBe(snapshot.refs['refs/heads/main'])
    // The undone commit's content is what is staged; the later edit is still unstaged.
    expect(await status(r)).toBe('MM a.txt\n?? untracked.txt')
    expect(await r.read('a.txt')).toBe('uncommitted\n')
    expect(await out(r, ['show', ':a.txt'])).toBe('third')
  })

  it('leaves HEAD on a branch that was checked out since the snapshot', async () => {
    const r = await fixture()
    const snapshot = await snapshotRefs(r.repo)
    await r.git(['checkout', '-q', 'feature'])
    await r.write('a.txt', 'feature work\n')
    await r.commit('feature work')

    await restoreRefs(r.repo, snapshot, { restoreHead: true })
    expect(await refs(r)).toEqual(snapshot.refs)
    expect(await out(r, ['symbolic-ref', '--short', 'HEAD'])).toBe('feature')
    expect(await status(r)).toBe('M  a.txt')
  })

  it('moves a detached HEAD back with restoreHead and leaves it alone without', async () => {
    const r = await fixture()
    await r.git(['checkout', '-q', '--detach'])
    const snapshot = await snapshotRefs(r.repo)
    const detachedAt = snapshot.head.type === 'detached' ? snapshot.head.sha : ''
    expect(detachedAt).not.toBe('')
    await r.write('detached.txt', 'committed while detached\n')
    await r.commit('detached work')

    await restoreRefs(r.repo, snapshot)
    expect(await head(r)).not.toBe(detachedAt)
    await restoreRefs(r.repo, snapshot, { restoreHead: true })
    expect(await head(r)).toBe(detachedAt)
    await expect(r.git(['symbolic-ref', '-q', 'HEAD'])).rejects.toThrow()
    expect(await status(r)).toBe('A  detached.txt')
  })

  it('makes an unborn branch unborn again, with its commits left staged', async () => {
    const r = await createTempRepo()
    const snapshot = await snapshotRefs(r.repo)
    await r.write('a.txt', 'committed later\n')
    await r.commit('first')
    await r.git(['branch', 'side-branch'])
    await r.git(['tag', 'v1'])

    await restoreRefs(r.repo, snapshot, { restoreHead: true })
    expect(await out(r, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/main')
    await expect(r.git(['rev-parse', '--verify', '-q', 'HEAD'])).rejects.toThrow()
    expect(await refs(r)).toEqual({})
    expect(await status(r)).toBe('A  a.txt')
    expect(await r.read('a.txt')).toBe('committed later\n')
  })

  it('restores a remote HEAD without writing through it into the branch it points at', async () => {
    const r = await fixture()
    await addRemote(r)
    await r.git(['remote', 'set-head', 'origin', 'main'])
    const snapshot = await snapshotRefs(r.repo)
    // Since then: the remote's HEAD moved to feature, and feature itself moved on.
    await r.git(['remote', 'set-head', 'origin', 'feature'])
    await r.git(['update-ref', 'refs/remotes/origin/feature', 'main'])

    await restoreRefs(r.repo, snapshot)
    expect(await out(r, ['rev-parse', 'refs/remotes/origin/HEAD'])).toBe(snapshot.refs['refs/remotes/origin/main'])
    expect(await out(r, ['rev-parse', 'refs/remotes/origin/feature'])).toBe(snapshot.refs['refs/remotes/origin/feature'])
  })

  it('deletes a remote HEAD created since, and only that', async () => {
    const r = await fixture()
    await addRemote(r)
    const snapshot = await snapshotRefs(r.repo)
    await r.git(['remote', 'set-head', 'origin', 'main'])

    await restoreRefs(r.repo, snapshot)
    expect(await refs(r)).toEqual(snapshot.refs)
    expect(await out(r, ['rev-parse', 'refs/remotes/origin/main'])).toBe(await out(r, ['rev-parse', 'main']))
  })
})

describe('createWorktreeBackup', () => {
  it('is null when nothing is modified', async () => {
    const r = await fixture()
    expect(await createWorktreeBackup(r.repo)).toBeNull()
    await r.write('untracked.txt', 'not tracked\n')
    expect(await createWorktreeBackup(r.repo)).toBeNull()
  })

  it('captures staged and unstaged changes as a commit without touching anything', async () => {
    const r = await fixture()
    await r.write('b.txt', 'staged\n')
    await r.git(['add', 'b.txt'])
    await r.write('a.txt', 'unstaged\n')
    await r.write('untracked.txt', 'not tracked\n')
    const before = await status(r)

    const sha = await createWorktreeBackup(r.repo)
    expect(sha).toMatch(/^[0-9a-f]{40}$/)
    expect(await status(r)).toBe(before)
    expect(await out(r, ['stash', 'list'])).toBe('')
    expect(await refs(r)).not.toHaveProperty('refs/stash')
    expect(await out(r, ['rev-parse', `${sha}^1`])).toBe(await head(r))
    expect(await out(r, ['show', `${sha}:a.txt`])).toBe('unstaged')
    expect(await out(r, ['show', `${sha}^2:b.txt`])).toBe('staged')
    expect(await out(r, ['show', `${sha}:untracked.txt`]).catch(() => '')).toBe('')
  })
})

describe('applyWorktreeBackup', () => {
  it('puts the staged and the unstaged changes back the way they were', async () => {
    const r = await fixture()
    await r.write('b.txt', 'staged\n')
    await r.git(['add', 'b.txt'])
    await r.write('a.txt', 'unstaged\n')
    const before = await status(r)
    const backup = await createWorktreeBackup(r.repo)

    await r.git(['reset', '-q', '--hard'])
    expect(await status(r)).toBe('')
    await applyWorktreeBackup(r.repo, backup ?? '')
    expect(await status(r)).toBe(before)
    expect(await r.read('a.txt')).toBe('unstaged\n')
    expect(await r.read('b.txt')).toBe('staged\n')
    expect(await out(r, ['stash', 'list'])).toBe('')
  })

  it('rejects with a GitError when the backup conflicts with what is there now', async () => {
    const r = await fixture()
    await r.write('a.txt', 'backed up\n')
    const backup = await createWorktreeBackup(r.repo)
    await r.git(['reset', '-q', '--hard'])
    await r.write('a.txt', 'something else\n')
    await r.commit('moved on')

    await expect(applyWorktreeBackup(r.repo, backup ?? '')).rejects.toBeInstanceOf(GitError)
    expect(await out(r, ['diff', '--name-only', '--diff-filter=U'])).toBe('a.txt')
    expect(await out(r, ['log', '-1', '--format=%s'])).toBe('moved on')
  })

  it('restores working-tree-only changes (including partially staged, binary, CRLF, and executable mode) while staged changes remain in the index', async () => {
    const r = await fixture()
    const binInitial = Buffer.from([0x00, 0x01, 0x02, 0x03])
    const binUpdated = Buffer.from([0x00, 0xff, 0xee, 0x04])
    const fs = await import('node:fs/promises')
    const pathMod = await import('node:path')
    await fs.writeFile(pathMod.join(r.dir, 'bin.dat'), binInitial)
    await r.write('crlf.txt', 'line1\r\nline2\r\n')
    await r.write('run.sh', '#!/bin/sh\necho one\n')
    await r.commit('assets')

    await r.write('b.txt', 'staged only\n')
    await r.git(['add', 'b.txt'])
    await r.write('a.txt', 'staged half\n')
    await r.git(['add', 'a.txt'])
    await r.write('a.txt', 'unstaged half\n')
    await fs.writeFile(pathMod.join(r.dir, 'bin.dat'), binUpdated)
    await r.write('crlf.txt', 'line1\r\nCHANGED\r\n')
    await fs.chmod(pathMod.join(r.dir, 'run.sh'), 0o755)
    const before = await status(r)

    const backup = await createWorktreeBackup(r.repo)
    // Simulate discardAllUnstaged: revert working tree to index, keep staged changes.
    await r.git(['checkout', '--', '.'])
    expect(await status(r)).toBe('M  a.txt\nA  b.txt')

    await applyWorktreeBackup(r.repo, backup ?? '', { mode: 'worktree' })
    expect(await status(r)).toBe(before)
    expect(await r.read('a.txt')).toBe('unstaged half\n')
    expect(await out(r, ['show', ':a.txt'])).toBe('staged half')
    expect(await r.read('b.txt')).toBe('staged only\n')
    expect(await fs.readFile(pathMod.join(r.dir, 'bin.dat'))).toEqual(binUpdated)
    expect(await r.read('crlf.txt')).toBe('line1\r\nCHANGED\r\n')
    expect((await fs.stat(pathMod.join(r.dir, 'run.sh'))).mode & 0o111).toBeTruthy()
  })

  it('restores only the specified paths in worktree mode without disturbing staged or other unstaged changes', async () => {
    const r = await fixture()
    await r.write('c.txt', 'base c\n')
    await r.commit('add c')
    await r.write('b.txt', 'staged\n')
    await r.git(['add', 'b.txt'])
    await r.write('a.txt', 'unstaged a\n')
    await r.write('c.txt', 'unstaged c\n')
    const backup = await createWorktreeBackup(r.repo)

    await r.git(['checkout', '--', 'a.txt'])
    expect(await r.read('a.txt')).not.toBe('unstaged a\n')
    expect(await r.read('c.txt')).toBe('unstaged c\n')

    await applyWorktreeBackup(r.repo, backup ?? '', { mode: 'worktree', paths: ['a.txt'] })
    expect(await r.read('a.txt')).toBe('unstaged a\n')
    expect(await r.read('c.txt')).toBe('unstaged c\n')
    expect(await r.read('b.txt')).toBe('staged\n')
    expect(await status(r)).toBe(' M a.txt\nA  b.txt\n M c.txt')
  })

  it('restores both staged and unstaged changes for only the specified paths in all mode', async () => {
    const r = await fixture()
    await r.write('c.txt', 'base c\n')
    await r.commit('add c')

    await r.write('a.txt', 'staged a\n')
    await r.git(['add', 'a.txt'])
    await r.write('a.txt', 'unstaged a\n')
    await r.write('b.txt', 'keep staged\n')
    await r.git(['add', 'b.txt'])
    await r.write('c.txt', 'keep unstaged\n')
    const backup = await createWorktreeBackup(r.repo)

    // Discard only a.txt (staged + unstaged).
    await r.git(['reset', '--quiet', 'HEAD', '--', 'a.txt'])
    await r.git(['checkout', '--', 'a.txt'])
    expect(await status(r)).toBe('A  b.txt\n M c.txt')

    await applyWorktreeBackup(r.repo, backup ?? '', { mode: 'all', paths: ['a.txt'] })
    expect(await status(r)).toBe('MM a.txt\nA  b.txt\n M c.txt')
    expect(await out(r, ['show', ':a.txt'])).toBe('staged a')
    expect(await r.read('a.txt')).toBe('unstaged a\n')
    expect(await out(r, ['show', ':b.txt'])).toBe('keep staged')
    expect(await r.read('c.txt')).toBe('keep unstaged\n')
  })
})
