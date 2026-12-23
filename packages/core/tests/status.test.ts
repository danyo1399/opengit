import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { getStatus, getStatusAt, listFiles } from '../src/git/status'
import { GitError, openRepo } from '../src/git/repo'
import { createTempRepo, type TestRepo } from './helpers'

/** The status entry for `path`, asserting that it exists. */
async function entry(t: TestRepo, path: string) {
  const change = (await getStatus(t.repo)).files.find((file) => file.path === path)
  expect(change, `no status entry for ${path}`).toBeDefined()
  return change!
}

/** A repo whose `main` tracks `origin/main`, pushed to a local bare repository. */
async function repoWithOrigin() {
  const t = await createTempRepo()
  const origin = await createTempRepo({ bare: true })
  await t.write('a.txt', 'one\n')
  await t.commit('one')
  await t.git(['remote', 'add', 'origin', origin.dir])
  await t.git(['push', '-q', '-u', 'origin', 'main'])
  return { t, origin }
}

describe('getStatus', () => {
  it('reports a clean repository', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const sha = await t.commit('first')
    expect(await getStatus(t.repo)).toEqual({
      head: { type: 'branch', name: 'main', sha },
      branch: { name: 'main', ahead: 0, behind: 0, gone: false },
      files: [],
      clean: true,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      conflictCount: 0,
    })
  })

  it('reports an unborn branch, with and without files', async () => {
    const t = await createTempRepo()
    const empty = await getStatus(t.repo)
    expect(empty.head).toEqual({ type: 'unborn', name: 'main' })
    expect(empty.branch).toEqual({ name: 'main', ahead: 0, behind: 0, gone: false })
    expect(empty.clean).toBe(true)

    await t.write('a.txt', 'a')
    await t.write('new dir/b c.txt', 'b')
    const status = await getStatus(t.repo)
    expect(status.head).toEqual({ type: 'unborn', name: 'main' })
    expect(status.branch).toEqual({ name: 'main', ahead: 0, behind: 0, gone: false })
    expect(status.clean).toBe(false)
    expect(status.untrackedCount).toBe(1 + 1)
    expect(status.stagedCount).toBe(0)
    // Untracked files are listed individually, never collapsed into their directory.
    expect(status.files.map((file) => file.path).sort()).toEqual(['a.txt', 'new dir/b c.txt'])
    expect(status.files.every((file) => file.untracked && file.kind === 'untracked')).toBe(true)
    expect(status.files.every((file) => !file.staged && !file.unstaged && !file.conflicted)).toBe(true)
  })

  it('lists untracked files individually and leaves ignored files out', async () => {
    const t = await createTempRepo()
    await t.write('.gitignore', '*.log\n')
    await t.commit('ignore logs')
    await t.write('deep/nested/one.log', 'x')
    await t.write('deep/nested/two.txt', 'x')
    await t.write('deep/three.txt', 'x')
    const status = await getStatus(t.repo)
    expect(status.files.map((file) => file.path).sort()).toEqual(['deep/nested/two.txt', 'deep/three.txt'])
    expect(status).toMatchObject({ clean: false, stagedCount: 0, unstagedCount: 0, untrackedCount: 2, conflictCount: 0 })
    expect(status.files[0]).toMatchObject({
      indexStatus: '?',
      worktreeStatus: '?',
      kind: 'untracked',
      staged: false,
      unstaged: false,
      untracked: true,
      conflicted: false,
    })
  })

  it('separates unstaged, staged and both at once', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'one\n')
    await t.write('b.txt', 'one\n')
    await t.write('c.txt', 'one\n')
    await t.commit('first')

    await t.write('a.txt', 'unstaged\n')
    await t.write('b.txt', 'staged\n')
    await t.git(['add', 'b.txt'])
    await t.write('c.txt', 'staged\n')
    await t.git(['add', 'c.txt'])
    await t.write('c.txt', 'staged then unstaged\n')

    expect(await entry(t, 'a.txt')).toEqual({
      path: 'a.txt',
      indexStatus: ' ',
      worktreeStatus: 'M',
      kind: 'modified',
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false,
    })
    expect(await entry(t, 'b.txt')).toMatchObject({ indexStatus: 'M', worktreeStatus: ' ', staged: true, unstaged: false, kind: 'modified' })
    // A file staged and then modified again keeps both changes and both status codes.
    expect(await entry(t, 'c.txt')).toMatchObject({ indexStatus: 'M', worktreeStatus: 'M', staged: true, unstaged: true, kind: 'modified' })
    const status = await getStatus(t.repo)
    expect(status).toMatchObject({ clean: false, stagedCount: 2, unstagedCount: 2, untrackedCount: 0, conflictCount: 0 })
  })

  it('handles added, deleted and type-changed files', async () => {
    const t = await createTempRepo()
    await t.write('gone.txt', 'bye\n')
    await t.write('old.txt', 'bye\n')
    await t.commit('first')

    await t.write('new staged.txt', 'hi\n')
    await t.git(['add', 'new staged.txt'])
    await t.write('new both.txt', 'hi\n')
    await t.git(['add', 'new both.txt'])
    await t.write('new both.txt', 'changed again\n')
    await t.write('added then deleted.txt', 'hi\n')
    await t.git(['add', 'added then deleted.txt'])
    await t.remove('added then deleted.txt')
    await t.remove('gone.txt')
    await t.git(['rm', '-q', 'old.txt'])

    const added = await entry(t, 'new staged.txt')
    expect('originalPath' in added).toBe(false)
    expect(added).toMatchObject({
      path: 'new staged.txt',
      indexStatus: 'A',
      worktreeStatus: ' ',
      kind: 'added',
      staged: true,
      unstaged: false,
    })
    expect(await entry(t, 'new both.txt')).toMatchObject({ indexStatus: 'A', worktreeStatus: 'M', kind: 'added', staged: true, unstaged: true })
    expect(await entry(t, 'added then deleted.txt')).toMatchObject({
      path: 'added then deleted.txt',
      indexStatus: 'A',
      worktreeStatus: 'D',
      kind: 'added',
      staged: true,
      unstaged: true,
    })
    expect(await entry(t, 'gone.txt')).toMatchObject({ indexStatus: ' ', worktreeStatus: 'D', kind: 'deleted', staged: false, unstaged: true })
    expect(await entry(t, 'old.txt')).toMatchObject({ indexStatus: 'D', worktreeStatus: ' ', kind: 'deleted', staged: true, unstaged: false })

    const status = await getStatus(t.repo)
    expect(status.stagedCount).toBe(4)
    expect(status.unstagedCount).toBe(3)
    expect(status.untrackedCount).toBe(0)
  })

  it('keeps paths with spaces and unicode intact', async () => {
    const t = await createTempRepo()
    const names = ['with space.txt', 'ünïcödé/日本語 ファイル.txt', 'dir with  double/trailing space file.txt']
    for (const name of names) await t.write(name, 'one\n')
    await t.commit('first')
    for (const name of names) await t.write(name, 'two\n')
    await t.write('untracked file ünï.txt', 'x')

    const status = await getStatus(t.repo)
    expect(status.files.map((file) => file.path).sort()).toEqual([...names, 'untracked file ünï.txt'].sort())
    for (const name of names) expect(await entry(t, name)).toMatchObject({ indexStatus: ' ', worktreeStatus: 'M', unstaged: true })
  })

  it('reports a staged rename, including the original path', async () => {
    const t = await createTempRepo()
    await t.write('old name.txt', 'one\ntwo\n')
    await t.commit('first')
    await t.git(['mv', 'old name.txt', 'new name ünï.txt'])
    const status = await getStatus(t.repo)
    expect(status.files).toHaveLength(1)
    expect(status.files[0]).toEqual({
      path: 'new name ünï.txt',
      originalPath: 'old name.txt',
      indexStatus: 'R',
      worktreeStatus: ' ',
      kind: 'renamed',
      staged: true,
      unstaged: false,
      untracked: false,
      conflicted: false,
    })
    expect(status.stagedCount).toBe(1)
  })

  it('reports a rename that is modified again in the working tree', async () => {
    const t = await createTempRepo()
    for (const line of ['one', 'two', 'three', 'four']) await t.write(`lines/${line}.txt`, `${line}\n`)
    await t.commit('first')
    await t.write('old.txt', 'one\ntwo\nthree\nfour\n')
    await t.commit('second')
    await t.git(['mv', 'old.txt', 'new.txt'])
    await t.write('new.txt', 'one!\ntwo\nthree\nfour\n')
    const status = await getStatus(t.repo)
    expect(status.files).toHaveLength(1)
    // The index holds the rename; the working tree copy differs from it.
    expect(status.files[0]).toMatchObject({ path: 'new.txt', originalPath: 'old.txt', indexStatus: 'R', kind: 'renamed', staged: true })
    expect(status.stagedCount).toBe(1)
  })

  it.skipIf(process.platform === 'win32')('reports a type change between a file and a symlink', async () => {
    const t = await createTempRepo()
    await t.write('link.txt', 'target.txt\n')
    await t.write('target.txt', 'content\n')
    await t.commit('first')
    await t.remove('link.txt')
    await fs.symlink('target.txt', path.join(t.dir, 'link.txt'))

    expect(await entry(t, 'link.txt')).toEqual({
      path: 'link.txt',
      indexStatus: ' ',
      worktreeStatus: 'T',
      kind: 'typechange',
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false,
    })
    await t.git(['add', 'link.txt'])
    expect(await entry(t, 'link.txt')).toMatchObject({ indexStatus: 'T', worktreeStatus: ' ', kind: 'typechange', staged: true, unstaged: false })
  })

  it('reports a detached HEAD without a branch summary', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const sha = await t.commit('first')
    await t.git(['checkout', '--detach', 'HEAD'])
    const status = await getStatus(t.repo)
    expect(status.head).toEqual({ type: 'detached', sha })
    expect(status.branch).toBeUndefined()
    expect('branch' in status).toBe(false)
    expect(status.clean).toBe(true)
  })

  it('reports a detached HEAD at a commit that is not on any branch', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    await t.commit('first')
    await t.git(['checkout', '--detach', 'HEAD'])
    await t.write('b.txt', 'b\n')
    const sha = await t.commit('detached work')
    const status = await getStatus(t.repo)
    expect(status.head).toEqual({ type: 'detached', sha })
    expect(status.branch).toBeUndefined()
  })

  it('reports a branch in sync with its upstream', async () => {
    const { t } = await repoWithOrigin()
    const status = await getStatus(t.repo)
    expect(status.branch).toEqual({ name: 'main', upstream: 'origin/main', ahead: 0, behind: 0, gone: false })
    expect(status.head.type).toBe('branch')
  })

  it('reports ahead, behind and both against the upstream', async () => {
    const { t } = await repoWithOrigin()

    await t.write('a.txt', 'two\n')
    await t.commit('two')
    expect((await getStatus(t.repo)).branch).toEqual({ name: 'main', upstream: 'origin/main', ahead: 1, behind: 0, gone: false })

    await t.git(['push', '-q', 'origin', 'main'])
    expect((await getStatus(t.repo)).branch).toMatchObject({ ahead: 0, behind: 0 })

    // origin/main moves on without the local branch.
    await t.git(['checkout', '-q', '-b', 'temporary'])
    await t.write('a.txt', 'three\n')
    await t.commit('three')
    await t.git(['push', '-q', 'origin', 'temporary:main'])
    await t.git(['fetch', '-q', 'origin'])
    await t.git(['checkout', '-q', 'main'])
    await t.git(['branch', '-q', '-D', 'temporary'])
    expect((await getStatus(t.repo)).branch).toMatchObject({ ahead: 0, behind: 1 })

    await t.write('a.txt', 'four\n')
    await t.commit('four')
    expect((await getStatus(t.repo)).branch).toEqual({ name: 'main', upstream: 'origin/main', ahead: 1, behind: 1, gone: false })
  })

  it('reports an upstream that is gone', async () => {
    const { t } = await repoWithOrigin()
    // What a prune leaves behind: the tracking ref is gone, the configuration still names it.
    await t.git(['update-ref', '-d', 'refs/remotes/origin/main'])
    expect((await getStatus(t.repo)).branch).toEqual({ name: 'main', upstream: 'origin/main', ahead: 0, behind: 0, gone: true })
  })

  it('omits the upstream of a branch that has none', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    await t.commit('first')
    const status = await getStatus(t.repo)
    expect(status.branch).toEqual({ name: 'main', ahead: 0, behind: 0, gone: false })
    expect('upstream' in status.branch!).toBe(false)
  })

  it('names other branches and nested branches', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const sha = await t.commit('first')
    await t.git(['checkout', '-q', '-b', 'feature/nested-ünï'])
    const status = await getStatus(t.repo)
    expect(status.head).toEqual({ type: 'branch', name: 'feature/nested-ünï', sha })
    expect(status.branch).toMatchObject({ name: 'feature/nested-ünï' })
  })
})

/** A repository in the middle of a merge with four conflicted files and one cleanly merged. */
async function conflictingRepo(): Promise<TestRepo> {
  const t = await createTempRepo()
  await t.write('both modified.txt', 'base\n')
  await t.write('modified here, deleted there.txt', 'base\n')
  await t.write('deleted here, modified there.txt', 'base\n')
  await t.write('clean merge.txt', 'base\n')
  await t.commit('base')

  await t.git(['checkout', '-q', '-b', 'feature'])
  await t.write('both modified.txt', 'theirs\n')
  await t.write('both added.txt', 'added by them\n')
  await t.write('clean merge.txt', 'changed by them\n')
  await t.remove('modified here, deleted there.txt')
  await t.write('deleted here, modified there.txt', 'changed by them\n')
  await t.commit('theirs')

  await t.git(['checkout', '-q', 'main'])
  await t.write('both modified.txt', 'ours\n')
  await t.write('both added.txt', 'added by us\n')
  await t.write('modified here, deleted there.txt', 'changed by us\n')
  await t.remove('deleted here, modified there.txt')
  await t.commit('ours')

  const merge = await t.repo.run(['merge', 'feature'], { allowFailure: true })
  expect(merge.exitCode).toBe(1)
  return t
}

describe('getStatus conflicts', () => {
  it('lists unmerged paths with their two status codes', async () => {
    const t = await conflictingRepo()
    const expected: [string, string, string][] = [
      ['both added.txt', 'A', 'A'],
      ['both modified.txt', 'U', 'U'],
      ['deleted here, modified there.txt', 'D', 'U'],
      ['modified here, deleted there.txt', 'U', 'D'],
    ]
    for (const [file, indexStatus, worktreeStatus] of expected) {
      expect(await entry(t, file), file).toEqual({
        path: file,
        indexStatus,
        worktreeStatus,
        kind: 'conflicted',
        staged: false,
        unstaged: false,
        untracked: false,
        conflicted: true,
      })
    }
  })

  it('counts conflicts separately from staged and unstaged changes', async () => {
    const t = await conflictingRepo()
    await t.write('untracked during merge.txt', 'x')
    const status = await getStatus(t.repo)
    expect(status.head.type).toBe('branch')
    expect(status.files).toHaveLength(6)
    // The cleanly merged file is staged, the untracked one is untracked, and neither counts as a conflict.
    expect(await entry(t, 'clean merge.txt')).toMatchObject({ indexStatus: 'M', worktreeStatus: ' ', staged: true, conflicted: false, kind: 'modified' })
    expect(await entry(t, 'untracked during merge.txt')).toMatchObject({ untracked: true, conflicted: false })
    expect(status).toMatchObject({ clean: false, stagedCount: 1, unstagedCount: 0, untrackedCount: 1, conflictCount: 4 })
  })
})

describe('getStatus submodules', () => {
  /** A repository with one initialised submodule, a clone of `source` checked out at its recorded commit. */
  async function repoWithSubmodule() {
    const t = await createTempRepo()
    const source = await createTempRepo()
    await source.write('a.txt', 'one\n')
    await source.commit('sub one')
    await source.write('a.txt', 'two\n')
    await source.commit('sub two')
    await t.write('a.txt', 'super\n')
    await t.commit('first')
    await t.git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source.dir, 'sub'])
    await t.commit('add submodule')
    return { t, inside: path.join(t.dir, 'sub') }
  }

  it('is clean right after the submodule is added', async () => {
    const { t } = await repoWithSubmodule()
    expect((await getStatus(t.repo)).files).toEqual([])
  })

  it('reports modified and untracked content inside the submodule', async () => {
    const { t, inside } = await repoWithSubmodule()

    await t.write('sub/a.txt', 'dirty\n')
    expect(await entry(t, 'sub')).toEqual({
      path: 'sub',
      indexStatus: ' ',
      worktreeStatus: 'M',
      kind: 'modified',
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false,
      submodule: { modified: true, untracked: false },
    })

    await t.write('sub/untracked.txt', 'x')
    expect((await entry(t, 'sub')).submodule).toEqual({ modified: true, untracked: true })

    await t.git(['checkout', '--', 'a.txt'], inside)
    expect((await entry(t, 'sub')).submodule).toEqual({ modified: false, untracked: true })
  })

  it('reports a different commit checked out in the submodule', async () => {
    const { t, inside } = await repoWithSubmodule()
    await t.git(['checkout', '-q', 'HEAD~1'], inside)
    let change = await entry(t, 'sub')
    expect(change.submodule).toEqual({ modified: true, untracked: false })
    expect(change).toMatchObject({ indexStatus: ' ', worktreeStatus: 'M', staged: false, unstaged: true })

    // Once the new commit is staged the submodule is in sync with the index again.
    await t.git(['add', 'sub'])
    change = await entry(t, 'sub')
    expect(change.submodule).toEqual({ modified: false, untracked: false })
    expect(change).toMatchObject({ indexStatus: 'M', worktreeStatus: ' ', staged: true, unstaged: false })
  })

  it('omits the submodule details of ordinary files', async () => {
    const { t } = await repoWithSubmodule()
    await t.write('a.txt', 'changed\n')
    const change = await entry(t, 'a.txt')
    expect('submodule' in change).toBe(false)
  })
})

describe('listFiles', () => {
  it('lists the files in a commit tree, independent of later commits and the working tree', async () => {
    const t = await createTempRepo()
    await t.write('README.md', '# demo\n')
    await t.write('src/app.ts', 'export const a = 1\n')
    await t.write('dir with space/ünï.txt', 'hi\n')
    const first = await t.commit('first')

    await t.remove('README.md')
    await t.write('src/added.ts', 'export const b = 2\n')
    const second = await t.commit('second')

    await t.write('untracked.txt', 'not committed\n')

    expect((await listFiles(t.repo, first)).sort()).toEqual(['README.md', 'dir with space/ünï.txt', 'src/app.ts'])
    expect((await listFiles(t.repo, second)).sort()).toEqual(['dir with space/ünï.txt', 'src/added.ts', 'src/app.ts'])
    expect((await listFiles(t.repo)).sort()).toEqual(['dir with space/ünï.txt', 'src/added.ts', 'src/app.ts', 'untracked.txt'])
  })

  it('lists commit files in a bare repository and rejects unknown revisions', async () => {
    const { t, origin } = await repoWithOrigin()
    const head = (await t.git(['rev-parse', 'HEAD'])).trim()
    expect(await listFiles(origin.repo)).toEqual([])
    expect(await listFiles(origin.repo, head)).toEqual(['a.txt'])
    await expect(listFiles(t.repo, 'does-not-exist')).rejects.toBeInstanceOf(GitError)
    await expect(listFiles(t.repo, '--all')).rejects.toBeInstanceOf(GitError)
  })
})

describe('getStatusAt', () => {
  it('matches getStatus on the main worktree and linked worktrees', async () => {
    const { t } = await repoWithOrigin()
    await t.write('a.txt', 'modified\n')
    await t.write('staged.txt', 'staged\n')
    await t.git(['add', 'staged.txt'])
    await t.write('untracked.txt', 'untracked\n')

    expect(await getStatusAt(t.repo, t.dir)).toEqual(await getStatus(t.repo))

    const wtDir = path.join(path.dirname(t.dir), `wt-${path.basename(t.dir)}`)
    await t.git(['worktree', 'add', '-q', '-b', 'feat', wtDir])
    try {
      await fs.writeFile(path.join(wtDir, 'feature.txt'), 'feat\n')
      await t.git(['add', 'feature.txt'], wtDir)
      await t.git(['commit', '-qm', 'feat commit'], wtDir)
      await t.git(['push', '-q', '-u', 'origin', 'feat'], wtDir)
      await fs.writeFile(path.join(wtDir, 'ahead.txt'), 'ahead\n')
      await t.git(['add', 'ahead.txt'], wtDir)
      await t.git(['commit', '-qm', 'ahead commit'], wtDir)
      await fs.writeFile(path.join(wtDir, 'dirty.txt'), 'dirty\n')

      const wtRepo = await openRepo(wtDir)
      expect(wtRepo).not.toBeNull()
      expect(await getStatusAt(t.repo, wtDir)).toEqual(await getStatus(wtRepo!))
    } finally {
      await t.git(['worktree', 'remove', '--force', wtDir]).catch(() => undefined)
      await fs.rm(wtDir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  it('returns null for missing paths, plain directories, and broken gitfiles', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'one\n')
    await t.commit('one')

    const parent = path.dirname(t.dir)
    const missingDir = path.join(parent, `missing-${path.basename(t.dir)}`)
    const plainDir = path.join(parent, `plain-${path.basename(t.dir)}`)
    const brokenDir = path.join(parent, `broken-${path.basename(t.dir)}`)
    await fs.mkdir(plainDir, { recursive: true })
    await fs.mkdir(brokenDir, { recursive: true })
    await fs.writeFile(path.join(brokenDir, '.git'), 'gitdir: /nonexistent/path/to/gitdir\n')
    try {
      expect(await getStatusAt(t.repo, missingDir)).toBeNull()
      expect(await getStatusAt(t.repo, plainDir)).toBeNull()
      expect(await getStatusAt(t.repo, brokenDir)).toBeNull()
    } finally {
      await fs.rm(plainDir, { recursive: true, force: true })
      await fs.rm(brokenDir, { recursive: true, force: true })
    }
  })
})
