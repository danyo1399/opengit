import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import type { Worktree } from '../src/types'
import { addWorktree, isWorktreeClean, listWorktrees, pruneWorktrees, removeWorktree } from '../src/git/worktree'
import { GitError } from '../src/git/repo'
import { createRepoTemplate, createTempRepo, type RepoTemplate, type TestRepo } from './helpers'

/** Trimmed git output, for comparisons. */
const out = (r: TestRepo, args: string[], cwd?: string): Promise<string> =>
  r.git(args, cwd).then((text) => text.trimEnd())

const head = (r: TestRepo): Promise<string> => out(r, ['rev-parse', 'HEAD'])

let fixtureTemplate: RepoTemplate | null = null

beforeAll(async () => {
  fixtureTemplate = await createRepoTemplate(async (r) => {
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    await r.write('a.txt', 'two\n')
    await r.commit('second')
    await r.git(['branch', 'feature', 'HEAD~1'])
  })
})

afterAll(async () => {
  await fixtureTemplate?.cleanup()
  fixtureTemplate = null
})

async function fixture(): Promise<TestRepo> {
  return fixtureTemplate!.clone()
}

/** A sibling directory for a worktree, removed when the test ends. */
async function worktreeDir(r: TestRepo, name: string): Promise<string> {
  const dir = path.join(r.dir, '..', `${path.basename(r.dir)}-${name}`)
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

/** The one linked worktree of the repository. */
async function linked(r: TestRepo): Promise<Worktree> {
  const worktree = (await listWorktrees(r.repo)).find((candidate) => !candidate.isMain)
  if (worktree === undefined) throw new Error('the repository has no linked worktree')
  return worktree
}

describe('listWorktrees', () => {
  it('lists the main worktree first', async () => {
    const r = await fixture()
    expect(await listWorktrees(r.repo)).toEqual([
      {
        path: r.repo.rootDir,
        name: path.basename(r.repo.rootDir),
        branch: 'main',
        sha: await head(r),
        isMain: true,
        isBare: false,
        locked: false,
        prunable: false,
      },
    ])
  })

  it('describes linked worktrees by branch or detached commit', async () => {
    const r = await fixture()
    const onBranch = await worktreeDir(r, 'branch')
    const detached = await worktreeDir(r, 'detached')
    await r.git(['worktree', 'add', '-q', onBranch, 'feature'])
    await r.git(['worktree', 'add', '-q', '--detach', detached, 'HEAD'])
    const [main, linkedBranch, linkedDetached] = await listWorktrees(r.repo)
    expect(await listWorktrees(r.repo)).toHaveLength(3)
    expect(main?.isMain).toBe(true)
    expect(linkedBranch).toEqual({
      path: await fs.realpath(onBranch),
      name: path.basename(onBranch),
      branch: 'feature',
      sha: await out(r, ['rev-parse', 'feature']),
      isMain: false,
      isBare: false,
      locked: false,
      prunable: false,
    })
    expect(linkedDetached).toMatchObject({ branch: undefined, sha: await head(r), isMain: false })
  })

  it('reports locked and prunable worktrees', async () => {
    const r = await fixture()
    const busy = await worktreeDir(r, 'busy')
    const gone = await worktreeDir(r, 'gone')
    await r.git(['worktree', 'add', '-q', busy, 'feature'])
    await r.git(['worktree', 'add', '-q', gone, '--detach', 'HEAD'])
    await r.git(['worktree', 'lock', '--reason', 'in use', busy])
    const [busyPath, gonePath] = await Promise.all([busy, gone].map((dir) => fs.realpath(dir)))
    await fs.rm(gone, { recursive: true })

    const worktrees = await listWorktrees(r.repo)
    expect(worktrees.find((worktree) => worktree.path === busyPath)).toMatchObject({ locked: true, prunable: false })
    expect(worktrees.find((worktree) => worktree.path === gonePath)).toMatchObject({ locked: false, prunable: true })
  })

  it('reports an unborn branch as all zeroes', async () => {
    const r = await createTempRepo()
    const [main] = await listWorktrees(r.repo)
    expect(main).toMatchObject({ branch: 'main', sha: '0'.repeat(40), isMain: true })
  })

  it('lists a bare repository', async () => {
    const r = await createTempRepo({ bare: true })
    expect(await listWorktrees(r.repo)).toEqual([
      { path: r.repo.rootDir, name: path.basename(r.repo.rootDir), branch: undefined, sha: '', isMain: true, isBare: true, locked: false, prunable: false },
    ])
  })

  it('finds the same worktrees from a linked worktree', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'linked')
    await addWorktree(r.repo, { path: dir, branch: 'feature' })
    const fromLinked = await r.open(dir)
    expect((await listWorktrees(fromLinked)).map((worktree) => worktree.isMain)).toEqual([true, false])
  })

  it('orders linked worktrees by creation date with the newest last', async () => {
    const r = await fixture()
    const zebra = await worktreeDir(r, 'zebra')
    const middle = await worktreeDir(r, 'middle')
    const alpha = await worktreeDir(r, 'alpha')
    const pause = () => new Promise((resolve) => setTimeout(resolve, 25))

    await addWorktree(r.repo, { path: zebra, newBranch: 'zebra' })
    await pause()
    await addWorktree(r.repo, { path: middle, newBranch: 'middle' })
    await pause()
    await addWorktree(r.repo, { path: alpha, newBranch: 'alpha' })

    // Git's raw output sorts linked worktrees alphabetically by admin directory name.
    const rawNames = (await r.git(['worktree', 'list', '--porcelain']))
      .trim()
      .split('\n\n')
      .map((block) => path.basename(block.split('\n')[0]!.slice('worktree '.length)))
    expect(rawNames).toEqual([path.basename(r.repo.rootDir), path.basename(alpha), path.basename(middle), path.basename(zebra)])

    const worktrees = await listWorktrees(r.repo)
    expect(worktrees.map((worktree) => worktree.branch)).toEqual(['main', 'zebra', 'middle', 'alpha'])

    // Committing or locking/unlocking the oldest linked worktree must not reorder it.
    await fs.writeFile(path.join(zebra, 'note.txt'), 'hello\n')
    await r.git(['add', 'note.txt'], zebra)
    await r.git(['commit', '-q', '-m', 'touch zebra'], zebra)
    await r.git(['worktree', 'lock', zebra])
    await r.git(['worktree', 'unlock', zebra])
    expect((await listWorktrees(r.repo)).map((worktree) => worktree.branch)).toEqual(['main', 'zebra', 'middle', 'alpha'])

    // Opening from any linked worktree reports the same creation order.
    const fromAlpha = await r.open(alpha)
    expect((await listWorktrees(fromAlpha)).map((worktree) => worktree.branch)).toEqual(['main', 'zebra', 'middle', 'alpha'])
  })

  it('keeps creation order for prunable worktrees and relative gitdir files', async () => {
    const r = await fixture()
    const zebra = await worktreeDir(r, 'zebra')
    const middle = await worktreeDir(r, 'middle')
    const alpha = await worktreeDir(r, 'alpha')
    const pause = () => new Promise((resolve) => setTimeout(resolve, 25))

    await addWorktree(r.repo, { path: zebra, newBranch: 'zebra' })
    await pause()
    await addWorktree(r.repo, { path: middle, newBranch: 'middle' })
    await pause()
    await addWorktree(r.repo, { path: alpha, newBranch: 'alpha' })

    // Rewrite alpha's admin gitdir file to a relative path (as `worktree.useRelativePaths = true` writes).
    const alphaAdmin = path.join(r.repo.commonDir, 'worktrees', path.basename(alpha))
    const alphaRealGitFile = path.join(await fs.realpath(alpha), '.git')
    await fs.writeFile(path.join(alphaAdmin, 'gitdir'), `${path.relative(alphaAdmin, alphaRealGitFile)}\n`)

    // Delete middle's directory so it becomes prunable.
    await fs.rm(middle, { recursive: true })

    const worktrees = await listWorktrees(r.repo)
    expect(worktrees.map((worktree) => ({ branch: worktree.branch, prunable: worktree.prunable }))).toEqual([
      { branch: 'main', prunable: false },
      { branch: 'zebra', prunable: false },
      { branch: 'middle', prunable: true },
      { branch: 'alpha', prunable: false },
    ])
  })

  it('falls back to git order when two worktrees have identical creation timestamps', async () => {
    const r = await fixture()
    const zebra = await worktreeDir(r, 'zebra')
    const alpha = await worktreeDir(r, 'alpha')

    await addWorktree(r.repo, { path: zebra, newBranch: 'zebra' })
    await addWorktree(r.repo, { path: alpha, newBranch: 'alpha' })

    // Pass an earlier timestamp so macOS APFS aligns birthtime as well as mtime.
    const sameTime = new Date(Date.now() - 60_000)
    for (const dir of [zebra, alpha]) {
      const commondir = path.join(r.repo.commonDir, 'worktrees', path.basename(dir), 'commondir')
      await fs.utimes(commondir, sameTime, sameTime)
    }

    const worktrees = await listWorktrees(r.repo)
    expect(worktrees.map((worktree) => worktree.branch)).toEqual(['main', 'alpha', 'zebra'])
  })
})

describe('addWorktree', () => {
  it('adds a worktree on a new branch', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'topic')
    const created = await addWorktree(r.repo, { path: dir, newBranch: 'topic' })
    expect(created).toMatchObject({ branch: 'topic', sha: await head(r), isMain: false, isBare: false, locked: false, prunable: false })
    expect(await fs.realpath(created.path)).toBe(await fs.realpath(dir))
    expect(await out(r, ['symbolic-ref', 'HEAD'], dir)).toBe('refs/heads/topic')
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('two\n')
    expect(await linked(r)).toEqual(created)
    expect(await out(r, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/main')
  })

  it('adds a worktree on an existing branch', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'existing')
    const created = await addWorktree(r.repo, { path: dir, branch: 'feature' })
    expect(created).toMatchObject({ branch: 'feature', sha: await out(r, ['rev-parse', 'feature']) })
    expect(await fs.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('one\n')
  })

  it('adds a detached worktree for a commit', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'sha')
    const created = await addWorktree(r.repo, { path: dir, sha: 'HEAD~1' })
    expect(created).toMatchObject({ branch: undefined, sha: await out(r, ['rev-parse', 'HEAD~1']) })
    await expect(r.git(['symbolic-ref', '-q', 'HEAD'], dir)).rejects.toThrow()
    expect(await out(r, ['rev-parse', 'HEAD'], dir)).toBe(created.sha)
  })

  it('detaches on a branch with detach', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'detached')
    const created = await addWorktree(r.repo, { path: dir, branch: 'feature', detach: true })
    expect(created).toMatchObject({ branch: undefined, sha: await out(r, ['rev-parse', 'feature']) })
    expect(await out(r, ['symbolic-ref', '-q', 'HEAD'], dir).catch(() => '')).toBe('')
  })

  it('starts a new branch at the given commit', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'from')
    const created = await addWorktree(r.repo, { path: dir, newBranch: 'from-first', sha: 'HEAD~1' })
    expect(created).toMatchObject({ branch: 'from-first', sha: await out(r, ['rev-parse', 'HEAD~1']) })
    expect(await out(r, ['rev-parse', 'refs/heads/from-first'])).toBe(created.sha)
  })

  it('resolves the path it was given to the recorded one', async () => {
    const r = await fixture()
    // macOS' temp directory is a symbolic link; git stores the real path.
    const dir = await worktreeDir(r, 'symlinked')
    const created = await addWorktree(r.repo, { path: dir, newBranch: 'symlinked' })
    expect(created.path).toBe(await fs.realpath(dir))
    expect(created.name).toBe(path.basename(dir))
  })

  it('rejects a branch that is checked out in another worktree unless forced', async () => {
    const r = await fixture()
    const first = await worktreeDir(r, 'first')
    const second = await worktreeDir(r, 'second')
    await addWorktree(r.repo, { path: first, branch: 'feature' })
    await expect(addWorktree(r.repo, { path: second, branch: 'feature' })).rejects.toBeInstanceOf(GitError)
    await expect(addWorktree(r.repo, { path: second, branch: 'feature' })).rejects.toThrow(/already used by worktree/)
    await expect(fs.stat(second)).rejects.toMatchObject({ code: 'ENOENT' })

    const forced = await addWorktree(r.repo, { path: second, branch: 'feature', force: true })
    expect(forced.branch).toBe('feature')
    expect(await out(r, ['symbolic-ref', 'HEAD'], second)).toBe('refs/heads/feature')
  })

  it('rejects a directory that is in use and a branch that does not or already does', async () => {
    const r = await fixture()
    const taken = await worktreeDir(r, 'taken')
    const fresh = await worktreeDir(r, 'fresh')
    const named = await worktreeDir(r, 'named')
    await fs.mkdir(taken)
    await fs.writeFile(path.join(taken, 'file.txt'), 'not empty\n')

    await expect(addWorktree(r.repo, { path: taken, newBranch: 'topic', force: true })).rejects.toBeInstanceOf(GitError)
    await expect(addWorktree(r.repo, { path: taken, newBranch: 'topic', force: true })).rejects.toThrow(/already exists/)
    await expect(addWorktree(r.repo, { path: fresh, branch: 'nope' })).rejects.toBeInstanceOf(GitError)
    await expect(addWorktree(r.repo, { path: named, newBranch: 'main' })).rejects.toBeInstanceOf(GitError)
    await expect(addWorktree(r.repo, { path: named, newBranch: 'main' })).rejects.toThrow(/already exists/)
    expect(await listWorktrees(r.repo)).toHaveLength(1)
  })

  it('accepts a directory that exists but is empty', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'empty')
    await fs.mkdir(dir)
    const created = await addWorktree(r.repo, { path: dir, newBranch: 'in-empty' })
    expect(created).toMatchObject({ branch: 'in-empty', isMain: false })
    expect(await listWorktrees(r.repo)).toHaveLength(2)
  })
})

describe('removeWorktree', () => {
  it('removes the directory and its administrative files', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'topic')
    await addWorktree(r.repo, { path: dir, newBranch: 'topic' })
    await removeWorktree(r.repo, dir)
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await listWorktrees(r.repo)).toHaveLength(1)
    // The branch stays behind.
    expect(await out(r, ['rev-parse', 'refs/heads/topic'])).toBe(await head(r))
  })

  it('refuses a worktree with changes unless forced', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'dirty')
    await addWorktree(r.repo, { path: dir, newBranch: 'dirty' })
    await fs.writeFile(path.join(dir, 'untracked.txt'), 'work\n')
    await expect(removeWorktree(r.repo, dir)).rejects.toBeInstanceOf(GitError)
    await expect(removeWorktree(r.repo, dir)).rejects.toThrow(/modified or untracked files/)
    expect(await fs.stat(dir)).toBeTruthy()

    await removeWorktree(r.repo, dir, { force: true })
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await listWorktrees(r.repo)).toHaveLength(1)
  })

  it('removes a locked worktree only with force', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'locked')
    await addWorktree(r.repo, { path: dir, newBranch: 'locked' })
    await r.git(['worktree', 'lock', dir])
    await expect(removeWorktree(r.repo, dir)).rejects.toBeInstanceOf(GitError)
    await expect(removeWorktree(r.repo, dir)).rejects.toThrow(/locked/)
    await removeWorktree(r.repo, dir, { force: true })
    expect(await listWorktrees(r.repo)).toHaveLength(1)
  })

  it('refuses the main worktree and a directory that is no worktree', async () => {
    const r = await fixture()
    await expect(removeWorktree(r.repo, r.dir, { force: true })).rejects.toBeInstanceOf(GitError)
    await expect(removeWorktree(r.repo, r.dir, { force: true })).rejects.toThrow(/main working tree/)
    await expect(removeWorktree(r.repo, path.join(r.dir, '..', 'not-a-worktree'))).rejects.toBeInstanceOf(GitError)
    await expect(removeWorktree(r.repo, path.join(r.dir, '..', 'not-a-worktree'))).rejects.toThrow(/is not a working tree/)
    expect(await listWorktrees(r.repo)).toHaveLength(1)
  })
})

describe('pruneWorktrees', () => {
  it('forgets worktrees whose directory is gone', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'gone')
    await addWorktree(r.repo, { path: dir, newBranch: 'gone' })
    await fs.rm(dir, { recursive: true })
    expect((await linked(r)).prunable).toBe(true)

    await pruneWorktrees(r.repo)
    expect(await listWorktrees(r.repo)).toHaveLength(1)
  })

  it('keeps locked worktrees and their branches', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'locked')
    await addWorktree(r.repo, { path: dir, newBranch: 'locked' })
    await r.git(['worktree', 'lock', dir])
    await fs.rm(dir, { recursive: true })

    await pruneWorktrees(r.repo)
    const worktrees = await listWorktrees(r.repo)
    expect(worktrees).toHaveLength(2)
    // git leaves a locked worktree alone, so it is not prunable either.
    expect(worktrees[1]).toMatchObject({ locked: true, prunable: false, branch: 'locked' })
    expect(await out(r, ['rev-parse', 'refs/heads/locked'])).toBe(await head(r))
  })
})

describe('isWorktreeClean', () => {
  it('detects clean, modified, staged, and untracked worktrees and fails closed on missing paths', async () => {
    const r = await fixture()
    const dir = await worktreeDir(r, 'clean-check')
    await addWorktree(r.repo, { path: dir, newBranch: 'clean-check' })

    expect(await isWorktreeClean(r.repo, dir)).toBe(true)

    // Untracked file makes the worktree dirty even when status.showUntrackedFiles=no is set.
    await r.git(['config', 'status.showUntrackedFiles', 'no'])
    await fs.writeFile(path.join(dir, 'untracked.txt'), 'untracked\n')
    expect(await isWorktreeClean(r.repo, dir)).toBe(false)

    // Staged addition makes it dirty.
    await r.git(['-C', dir, 'add', 'untracked.txt'])
    expect(await isWorktreeClean(r.repo, dir)).toBe(false)

    // Resetting returns it to clean.
    await r.git(['-C', dir, 'reset', '--hard', 'HEAD'])
    await fs.rm(path.join(dir, 'untracked.txt'), { force: true })
    expect(await isWorktreeClean(r.repo, dir)).toBe(true)

    // Modifying a tracked file makes it dirty.
    await fs.writeFile(path.join(dir, 'file.txt'), 'edited\n')
    expect(await isWorktreeClean(r.repo, dir)).toBe(false)

    // Non-existent path fails closed.
    expect(await isWorktreeClean(r.repo, path.join(r.dir, '..', 'does-not-exist'))).toBe(false)
  })
})
