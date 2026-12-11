import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { stashApply, stashDrop, stashEditMessage, stashPop, stashPush, stashShow } from '../src/git/stash'
import { GitError } from '../src/git/repo'
import { createRepoTemplate, type RepoTemplate, type TestRepo } from './helpers'

/** Trimmed git output, for comparisons. */
const out = (r: TestRepo, args: string[]): Promise<string> => r.git(args).then((text) => text.trimEnd())

const head = (r: TestRepo): Promise<string> => out(r, ['rev-parse', 'HEAD'])

const stashList = (r: TestRepo): Promise<string> => out(r, ['stash', 'list'])

/** Lines that differ from HEAD, staged ones first (`git status --porcelain`). */
const changes = (r: TestRepo): Promise<string> => out(r, ['status', '--porcelain', '--untracked-files=all'])

let fixtureTemplate: RepoTemplate | null = null

beforeAll(async () => {
  fixtureTemplate = await createRepoTemplate(async (r) => {
    await r.write('a.txt', 'line1\nline2\nline3\n')
    await r.write('b.txt', 'b\n')
    await r.commit('first')
  })
})

afterAll(async () => {
  await fixtureTemplate?.cleanup()
  fixtureTemplate = null
})

async function fixture(): Promise<TestRepo> {
  return fixtureTemplate!.clone()
}

/** Leave a change to `a.txt` in the stash and move the branch on, so applying it conflicts. */
async function conflictingApply(): Promise<TestRepo> {
  const r = await fixture()
  await r.write('a.txt', 'stashed\n')
  await stashPush(r.repo)
  await r.write('a.txt', 'moved on\n')
  await r.commit('second')
  return r
}

describe('stashPush', () => {
  it('stashes the working tree changes and describes the new entry', async () => {
    const r = await fixture()
    const base = await head(r)
    await r.write('a.txt', 'changed\n')
    const stash = await stashPush(r.repo)
    expect(stash).toMatchObject({ index: 0, branch: 'main', baseSha: base, untracked: false, message: 'WIP on main: ' + `${base.slice(0, 7)} first` })
    expect(stash?.sha).toBe(await out(r, ['rev-parse', 'refs/stash']))
    expect(stash?.date).toBeGreaterThan(0)
    expect(await changes(r)).toBe('')
    expect(await r.read('a.txt')).toBe('line1\nline2\nline3\n')
    expect(await stashList(r)).toBe(`stash@{0}: ${stash?.message}`)
  })

  it('returns null when there is nothing to stash', async () => {
    const r = await fixture()
    expect(await stashPush(r.repo)).toBeNull()
    expect(await stashList(r)).toBe('')
    expect(await r.git(['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => '')).toBe('')
  })

  it('keeps a message', async () => {
    const r = await fixture()
    await r.write('a.txt', 'changed\n')
    const stash = await stashPush(r.repo, { message: 'my message' })
    expect(stash?.message).toBe('On main: my message')
    expect(await stashList(r)).toBe('stash@{0}: On main: my message')
  })

  it('includes untracked files with includeUntracked', async () => {
    const r = await fixture()
    await r.write('new.txt', 'untracked\n')
    const stash = await stashPush(r.repo, { includeUntracked: true })
    expect(stash?.untracked).toBe(true)
    expect(await r.exists('new.txt')).toBe(false)
    expect(await out(r, ['show', 'stash@{0}^3:new.txt'])).toBe('untracked')
  })

  it('leaves untracked files alone by default', async () => {
    const r = await fixture()
    await r.write('a.txt', 'changed\n')
    await r.write('new.txt', 'untracked\n')
    const stash = await stashPush(r.repo)
    expect(stash?.untracked).toBe(false)
    expect(await r.read('new.txt')).toBe('untracked\n')
  })

  it('includes ignored files with all', async () => {
    const r = await fixture()
    await r.write('.gitignore', '*.log\n')
    await r.commit('ignore logs')
    await r.write('debug.log', 'ignored\n')
    await r.write('new.txt', 'untracked\n')
    expect(await stashPush(r.repo, { all: true })).toMatchObject({ untracked: true })
    expect(await r.exists('debug.log')).toBe(false)
    expect(await r.exists('new.txt')).toBe(false)
    expect(await out(r, ['show', 'stash@{0}^3:debug.log'])).toBe('ignored')
  })

  it('keeps the index with keepIndex', async () => {
    const r = await fixture()
    await r.write('b.txt', 'staged\n')
    await r.git(['add', 'b.txt'])
    await r.write('a.txt', 'unstaged\n')
    await stashPush(r.repo, { keepIndex: true })
    expect(await out(r, ['diff', '--cached', '--name-only'])).toBe('b.txt')
    expect(await out(r, ['diff', '--name-only'])).toBe('')
    expect(await r.read('b.txt')).toBe('staged\n')
    expect(await r.read('a.txt')).toBe('line1\nline2\nline3\n')
  })

  it('stashes only the given paths', async () => {
    const r = await fixture()
    await r.write('a.txt', 'changed a\n')
    await r.write('b.txt', 'changed b\n')
    const stash = await stashPush(r.repo, { paths: ['b.txt'] })
    expect(stash).not.toBeNull()
    expect(await r.read('b.txt')).toBe('b\n')
    expect(await r.read('a.txt')).toBe('changed a\n')
    expect((await stashShow(r.repo, 0)).map((diff) => diff.path)).toEqual(['b.txt'])
  })

  it('returns null when the given paths have no changes', async () => {
    const r = await fixture()
    await r.write('a.txt', 'changed\n')
    expect(await stashPush(r.repo, { paths: ['b.txt'] })).toBeNull()
    expect(await stashList(r)).toBe('')
    expect(await r.read('a.txt')).toBe('changed\n')
  })

  it('stashes only the given untracked path when includeUntracked is true', async () => {
    const r = await fixture()
    await r.write('a.txt', 'modified a\n')
    await r.write('only-this.txt', 'stash me\n')
    await r.write('leave-me.txt', 'keep me\n')
    const stash = await stashPush(r.repo, { paths: ['only-this.txt'], includeUntracked: true })
    expect(stash).not.toBeNull()
    expect(await r.exists('only-this.txt')).toBe(false)
    expect(await r.read('leave-me.txt')).toBe('keep me\n')
    expect(await r.read('a.txt')).toBe('modified a\n')
  })

  it('names the branch "(no branch)" on a detached head', async () => {
    const r = await fixture()
    await r.git(['checkout', '-q', '--detach'])
    await r.write('a.txt', 'changed\n')
    const stash = await stashPush(r.repo)
    expect(stash?.branch).toBe('(no branch)')
    expect(stash?.message).toMatch(/^WIP on \(no branch\): /)
  })

  it('reports the newest entry as index 0', async () => {
    const r = await fixture()
    await r.write('a.txt', 'first change\n')
    const older = await stashPush(r.repo, { message: 'older' })
    await r.write('a.txt', 'second change\n')
    const newer = await stashPush(r.repo, { message: 'newer' })
    expect(older?.index).toBe(0)
    expect(newer?.index).toBe(0)
    expect(await stashList(r)).toBe('stash@{0}: On main: newer\nstash@{1}: On main: older')
  })
})

describe('stashApply', () => {
  it('applies the changes and keeps the entry', async () => {
    const r = await fixture()
    await r.write('a.txt', 'stashed\n')
    await stashPush(r.repo)
    expect(await stashApply(r.repo, 0)).toEqual({ status: 'clean', conflicted: [] })
    expect(await r.read('a.txt')).toBe('stashed\n')
    expect(await changes(r)).toBe(' M a.txt')
    expect(await stashList(r)).not.toBe('')
  })

  it('restores the staged state with restoreIndex', async () => {
    const r = await fixture()
    await r.write('b.txt', 'staged\n')
    await r.git(['add', 'b.txt'])
    await r.write('a.txt', 'unstaged\n')
    await stashPush(r.repo)

    expect(await stashApply(r.repo, 0, { restoreIndex: true })).toEqual({ status: 'clean', conflicted: [] })
    expect(await out(r, ['diff', '--cached', '--name-only'])).toBe('b.txt')
    expect(await out(r, ['diff', '--name-only'])).toBe('a.txt')
  })

  it('leaves everything unstaged without restoreIndex', async () => {
    const r = await fixture()
    await r.write('b.txt', 'staged\n')
    await r.git(['add', 'b.txt'])
    await stashPush(r.repo)
    await stashApply(r.repo, 0)
    expect(await out(r, ['diff', '--cached', '--name-only'])).toBe('')
    expect(await out(r, ['diff', '--name-only'])).toBe('b.txt')
  })

  it('returns the conflicts when the apply stops on one', async () => {
    const r = await conflictingApply()
    const before = await stashList(r)
    expect(await stashApply(r.repo, 0)).toEqual({ status: 'conflicts', conflicted: ['a.txt'] })
    expect(await changes(r)).toBe('UU a.txt')
    expect(await r.read('a.txt')).toContain('<<<<<<<')
    expect(await out(r, ['ls-files', '-u'])).toContain('a.txt')
    expect(await stashList(r)).toBe(before)
  })

  it('applies an older entry by index', async () => {
    const r = await fixture()
    await r.write('a.txt', 'first change\n')
    await stashPush(r.repo, { message: 'older' })
    await r.write('a.txt', 'second change\n')
    await stashPush(r.repo, { message: 'newer' })
    await stashApply(r.repo, 1)
    expect(await r.read('a.txt')).toBe('first change\n')
  })

  it('rejects when local changes would be overwritten, and keeps the entry', async () => {
    const r = await fixture()
    await r.write('a.txt', 'stashed\n')
    await stashPush(r.repo)
    await r.write('a.txt', 'local edit\n')
    await expect(stashApply(r.repo, 0)).rejects.toBeInstanceOf(GitError)
    await expect(stashApply(r.repo, 0)).rejects.toThrow(/would be overwritten by merge/)
    expect(await r.read('a.txt')).toBe('local edit\n')
    expect(await stashList(r)).not.toBe('')
  })

  it('rejects an index past the end of the list', async () => {
    const r = await fixture()
    await r.write('a.txt', 'stashed\n')
    await stashPush(r.repo)
    await expect(stashApply(r.repo, 1)).rejects.toBeInstanceOf(GitError)
    await expect(stashApply(r.repo, 1)).rejects.toThrow(/only has 1 entr/)
    expect(await stashList(r)).not.toBe('')
  })

  it('rejects an index past the end of an empty list', async () => {
    const r = await fixture()
    await expect(stashApply(r.repo, 0)).rejects.toBeInstanceOf(GitError)
  })

  it('rejects a negative or fractional index', async () => {
    const r = await fixture()
    await r.write('a.txt', 'stashed\n')
    await stashPush(r.repo)
    await expect(stashApply(r.repo, -1)).rejects.toBeInstanceOf(RangeError)
    await expect(stashApply(r.repo, 0.5)).rejects.toBeInstanceOf(RangeError)
    expect(await stashList(r)).not.toBe('')
  })
})

describe('stashPop', () => {
  it('applies the entry and drops it', async () => {
    const r = await fixture()
    await r.write('a.txt', 'stashed\n')
    await stashPush(r.repo)
    expect(await stashPop(r.repo, 0)).toEqual({ status: 'clean', conflicted: [] })
    expect(await r.read('a.txt')).toBe('stashed\n')
    expect(await stashList(r)).toBe('')
    expect(await r.git(['rev-parse', '-q', '--verify', 'refs/stash']).catch(() => '')).toBe('')
  })

  it('drops only the entry that was applied', async () => {
    const r = await fixture()
    await r.write('a.txt', 'first change\n')
    await stashPush(r.repo, { message: 'older' })
    await r.write('a.txt', 'second change\n')
    await stashPush(r.repo, { message: 'newer' })
    await stashPop(r.repo, 1)
    expect(await r.read('a.txt')).toBe('first change\n')
    expect(await stashList(r)).toBe('stash@{0}: On main: newer')
  })

  it('keeps the entry when the apply conflicts', async () => {
    const r = await conflictingApply()
    const before = await stashList(r)
    expect(await stashPop(r.repo, 0)).toEqual({ status: 'conflicts', conflicted: ['a.txt'] })
    expect(await changes(r)).toBe('UU a.txt')
    expect(await stashList(r)).toBe(before)
  })

  it('keeps the entry when the apply is refused', async () => {
    const r = await fixture()
    await r.write('a.txt', 'stashed\n')
    await stashPush(r.repo)
    await r.write('a.txt', 'local edit\n')
    await expect(stashPop(r.repo, 0)).rejects.toBeInstanceOf(GitError)
    expect(await stashList(r)).not.toBe('')
  })
})

describe('stashDrop', () => {
  it('removes the entry and renumbers the rest', async () => {
    const r = await fixture()
    await r.write('a.txt', 'first change\n')
    await stashPush(r.repo, { message: 'older' })
    await r.write('a.txt', 'second change\n')
    await stashPush(r.repo, { message: 'newer' })
    await stashDrop(r.repo, 0)
    expect(await stashList(r)).toBe('stash@{0}: On main: older')
    await stashDrop(r.repo, 0)
    expect(await stashList(r)).toBe('')
    expect(await r.read('a.txt')).toBe('line1\nline2\nline3\n')
  })

  it('rejects an index past the end of the list', async () => {
    const r = await fixture()
    await r.write('a.txt', 'stashed\n')
    await stashPush(r.repo)
    await expect(stashDrop(r.repo, 5)).rejects.toBeInstanceOf(GitError)
    await expect(stashDrop(r.repo, 5)).rejects.toThrow(/only has 1 entr/)
    expect(await stashList(r)).not.toBe('')
  })

  it('rejects an index on an empty list', async () => {
    const r = await fixture()
    await expect(stashDrop(r.repo, 0)).rejects.toBeInstanceOf(GitError)
    await expect(stashDrop(r.repo, 0)).rejects.toThrow(/is not a valid reference/)
  })

  it('rejects a negative index', async () => {
    const r = await fixture()
    await expect(stashDrop(r.repo, -1)).rejects.toBeInstanceOf(RangeError)
  })
})

describe('stashShow', () => {
  it('lists the changed files with line counts and no hunks', async () => {
    const r = await fixture()
    await r.write('new.txt', 'one\ntwo\n')
    await r.remove('b.txt')
    await r.write('a.txt', 'line1\nchanged\nline3\nextra\n')
    await stashPush(r.repo, { includeUntracked: false })

    expect(await stashShow(r.repo, 0)).toEqual([
      { path: 'a.txt', oldPath: 'a.txt', status: 'modified', binary: false, similarity: undefined, additions: 2, deletions: 1, hunks: [], isImage: false, truncated: false },
      { path: 'b.txt', oldPath: 'b.txt', status: 'deleted', binary: false, similarity: undefined, additions: 0, deletions: 1, hunks: [], isImage: false, truncated: false },
    ])
  })

  it('reports renames, binary files and images', async () => {
    const r = await fixture()
    await r.write('bin.dat', 'text version\n')
    await r.write('logo.png', 'not really a png\n')
    await r.commit('more files')
    await r.git(['mv', 'a.txt', 'renamed.txt'])
    await r.write('bin.dat', 'bin\0\x01\x02\n')
    await r.write('logo.png', 'other fake png\n')
    await stashPush(r.repo)

    expect(await stashShow(r.repo, 0)).toEqual([
      { path: 'bin.dat', oldPath: 'bin.dat', status: 'modified', binary: true, similarity: undefined, additions: 0, deletions: 0, hunks: [], isImage: false, truncated: false },
      { path: 'logo.png', oldPath: 'logo.png', status: 'modified', binary: false, similarity: undefined, additions: 1, deletions: 1, hunks: [], isImage: true, truncated: false },
      { path: 'renamed.txt', oldPath: 'a.txt', status: 'renamed', binary: false, similarity: 100, additions: 0, deletions: 0, hunks: [], isImage: false, truncated: false },
    ])
  })

  it('includes untracked files for untracked-only and mixed stashes', async () => {
    const r = await fixture()
    await r.write('only-untracked.txt', 'hello\nworld\n')
    await stashPush(r.repo, { includeUntracked: true })
    expect(await stashShow(r.repo, 0)).toEqual([
      {
        path: 'only-untracked.txt',
        oldPath: 'only-untracked.txt',
        status: 'added',
        binary: false,
        similarity: undefined,
        additions: 2,
        deletions: 0,
        hunks: [],
        isImage: false,
        truncated: false,
      },
    ])

    await r.write('a.txt', 'line1\nchanged\nline3\n')
    await r.write('also-untracked.txt', 'extra\n')
    await stashPush(r.repo, { includeUntracked: true })
    expect(await stashShow(r.repo, 0)).toEqual([
      {
        path: 'a.txt',
        oldPath: 'a.txt',
        status: 'modified',
        binary: false,
        similarity: undefined,
        additions: 1,
        deletions: 1,
        hunks: [],
        isImage: false,
        truncated: false,
      },
      {
        path: 'also-untracked.txt',
        oldPath: 'also-untracked.txt',
        status: 'added',
        binary: false,
        similarity: undefined,
        additions: 1,
        deletions: 0,
        hunks: [],
        isImage: false,
        truncated: false,
      },
    ])
  })

  it('rejects an index past the end of the list', async () => {
    const r = await fixture()
    await expect(stashShow(r.repo, 0)).rejects.toBeInstanceOf(GitError)
    await expect(stashShow(r.repo, -1)).rejects.toBeInstanceOf(RangeError)
  })
})

describe('stashEditMessage', () => {
  it('updates the message at index 0 while preserving tree, parents and branch prefix', async () => {
    const r = await fixture()
    const base = await head(r)
    await r.write('a.txt', 'stashed\n')
    const created = await stashPush(r.repo, { message: 'original' })
    expect(created).not.toBeNull()

    const updated = await stashEditMessage(r.repo, 0, 'renamed stash')
    expect(updated).toMatchObject({
      index: 0,
      branch: 'main',
      baseSha: base,
      untracked: false,
      message: 'renamed stash',
    })
    expect(updated.sha).not.toBe(created!.sha)
    expect(updated.date).toBe(created!.date)
    expect(await stashList(r)).toBe('stash@{0}: On main: renamed stash')
    expect((await stashShow(r.repo, 0)).map((diff) => diff.path)).toEqual(['a.txt'])
  })

  it('edits a non-zero index without disturbing newer or older stashes', async () => {
    const r = await fixture()
    await r.write('a.txt', 'oldest change\n')
    await stashPush(r.repo, { message: 'oldest' })
    await r.write('a.txt', 'middle change\n')
    await stashPush(r.repo, { message: 'middle' })
    await r.write('a.txt', 'newest change\n')
    await stashPush(r.repo, { message: 'newest' })

    const updated = await stashEditMessage(r.repo, 1, 'middle renamed')
    expect(updated.index).toBe(1)
    expect(updated.message).toBe('middle renamed')
    expect(await stashList(r)).toBe([
      'stash@{0}: On main: newest',
      'stash@{1}: On main: middle renamed',
      'stash@{2}: On main: oldest',
    ].join('\n'))

    await stashApply(r.repo, 1)
    expect(await r.read('a.txt')).toBe('middle change\n')
  })

  it('preserves untracked files (^3) when editing a stash message', async () => {
    const r = await fixture()
    await r.write('a.txt', 'tracked\n')
    await r.write('new.txt', 'untracked\n')
    await stashPush(r.repo, { includeUntracked: true, message: 'with untracked' })

    const updated = await stashEditMessage(r.repo, 0, 'still has untracked')
    expect(updated.untracked).toBe(true)
    expect(await out(r, ['show', 'stash@{0}^3:new.txt'])).toBe('untracked')

    await stashApply(r.repo, 0)
    expect(await r.read('new.txt')).toBe('untracked\n')
  })

  it('normalizes whitespace/newlines and rejects empty messages or invalid indices', async () => {
    const r = await fixture()
    await r.write('a.txt', 'changed\n')
    await stashPush(r.repo)

    const updated = await stashEditMessage(r.repo, 0, '  line1\nline2  ')
    expect(updated.message).toBe('line1 line2')
    expect(await stashList(r)).toBe('stash@{0}: On main: line1 line2')

    await expect(stashEditMessage(r.repo, 0, '   ')).rejects.toThrow(/cannot be empty/)
    await expect(stashEditMessage(r.repo, 3, 'valid')).rejects.toBeInstanceOf(GitError)
    await expect(stashEditMessage(r.repo, -1, 'valid')).rejects.toBeInstanceOf(RangeError)
  })
})
