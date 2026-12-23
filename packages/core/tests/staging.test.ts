import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GitError } from '../src/git/repo'
import { diffUntracked } from '../src/git/diff'
import { applyPatch, discard, discardAll, stage, stageAll, unstage, unstageAll } from '../src/git/staging'
import { buildHunkPatch } from '../src/diff/patch'
import { createRepoTemplate, createTempRepo, type RepoTemplate, type TestRepo } from './helpers'

/** Sorted `git status --porcelain` entries, straight from git (`-z`: no quoting). */
const status = async (r: TestRepo): Promise<string[]> =>
  (await r.git(['status', '--porcelain=v1', '--untracked-files=all', '-z'])).split('\0').filter(Boolean).sort()

let seededTemplate: RepoTemplate | null = null

beforeAll(async () => {
  seededTemplate = await createRepoTemplate(async (r) => {
    await r.write('a.txt', 'one\n')
    await r.write('dir/d.txt', 'deep\n')
    await r.commit('first')
  })
})

afterAll(async () => {
  await seededTemplate?.cleanup()
  seededTemplate = null
})

async function seeded(): Promise<TestRepo> {
  return seededTemplate!.clone()
}

/** Stop the repository in a conflicted merge: `both.txt` has three stages, `deleted.txt` two. */
async function conflict(r: TestRepo): Promise<void> {
  await r.write('both.txt', 'line1\nbase\nline3\n')
  await r.write('deleted.txt', 'keep me\n')
  await r.write('clean.txt', 'clean\n')
  await r.commit('base')
  await r.git(['checkout', '-q', '-b', 'other'])
  await r.write('both.txt', 'line1\ntheirs\nline3\n')
  await r.remove('deleted.txt')
  await r.commit('other')
  await r.git(['checkout', '-q', 'main'])
  await r.write('both.txt', 'line1\nours\nline3\n')
  await r.write('deleted.txt', 'changed here\n')
  await r.commit('main')
  await r.git(['merge', 'other']).catch(() => '')
}

describe('stage', () => {
  it('stages new, modified and deleted files, and directories as pathspecs', async () => {
    const r = await seeded()
    await r.write('a.txt', 'changed\n')
    await r.write('new.txt', 'new\n')
    await r.remove('dir/d.txt')
    await r.write('dir/e.txt', 'e\n')

    await stage(r.repo, ['a.txt'])
    expect(await status(r)).toEqual([' D dir/d.txt', '?? dir/e.txt', '?? new.txt', 'M  a.txt'])

    await stage(r.repo, ['new.txt'])
    expect(await status(r)).toEqual([' D dir/d.txt', '?? dir/e.txt', 'A  new.txt', 'M  a.txt'])

    await stage(r.repo, ['dir'])
    expect(await status(r)).toEqual(['A  dir/e.txt', 'A  new.txt', 'D  dir/d.txt', 'M  a.txt'])
    expect(await r.git(['diff', '--name-only'])).toBe('')
    expect(await r.git(['show', ':a.txt'])).toBe('changed\n')
    expect(await r.git(['ls-files', '--', 'dir'])).toBe('dir/e.txt\n')
  })

  it('does nothing for an empty list', async () => {
    const r = await seeded()
    await r.write('a.txt', 'changed\n')
    await stage(r.repo, [])
    expect(await status(r)).toEqual([' M a.txt'])
  })

  it('rejects a path git does not know and stages nothing else', async () => {
    const r = await seeded()
    await r.write('a.txt', 'changed\n')
    await expect(stage(r.repo, ['a.txt', 'nope.txt'])).rejects.toBeInstanceOf(GitError)
    expect(await status(r)).toEqual([' M a.txt'])
  })

  it('takes names that look like options or wildcards literally', async () => {
    const r = await seeded()
    await r.write('-odd.txt', 'x\n')
    await r.write('a[b].txt', 'y\n')
    await r.write('sp ace.txt', 'z\n')
    await stage(r.repo, ['-odd.txt', 'a[b].txt', 'sp ace.txt'])
    expect(await status(r)).toEqual(['A  -odd.txt', 'A  a[b].txt', 'A  sp ace.txt'])
  })
})

describe('stageAll', () => {
  it('stages everything, untracked files included', async () => {
    const r = await seeded()
    await r.write('a.txt', 'changed\n')
    await r.remove('dir/d.txt')
    await r.write('new.txt', 'new\n')
    await stageAll(r.repo)
    expect(await status(r)).toEqual(['A  new.txt', 'D  dir/d.txt', 'M  a.txt'])
  })

  it('leaves untracked files alone with includeUntracked: false', async () => {
    const r = await seeded()
    await r.write('a.txt', 'changed\n')
    await r.write('new.txt', 'new\n')
    await stageAll(r.repo, { includeUntracked: false })
    expect(await status(r)).toEqual(['?? new.txt', 'M  a.txt'])

    await stageAll(r.repo, { includeUntracked: true })
    expect(await status(r)).toEqual(['A  new.txt', 'M  a.txt'])
  })
})

describe('unstage', () => {
  it('returns the index to HEAD for the given paths and leaves the working tree alone', async () => {
    const r = await seeded()
    await r.write('a.txt', 'changed\n')
    await r.write('new.txt', 'new\n')
    await r.remove('dir/d.txt')
    await r.git(['add', '-A'])
    expect(await status(r)).toEqual(['A  new.txt', 'D  dir/d.txt', 'M  a.txt'])

    await unstage(r.repo, ['new.txt', 'dir/d.txt'])
    expect(await status(r)).toEqual([' D dir/d.txt', '?? new.txt', 'M  a.txt'])
    expect(await r.read('new.txt')).toBe('new\n')
    expect(await r.exists('dir/d.txt')).toBe(false)
    expect(await r.git(['show', ':a.txt'])).toBe('changed\n')
  })

  it('accepts a directory as pathspec', async () => {
    const r = await seeded()
    await r.write('dir/d.txt', 'changed\n')
    await r.write('dir/e.txt', 'new\n')
    await r.git(['add', 'dir'])
    await unstage(r.repo, ['dir'])
    expect(await status(r)).toEqual([' M dir/d.txt', '?? dir/e.txt'])
  })

  it('drops the entries on an unborn branch, where there is no HEAD', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'a\n')
    await r.write('dir/b.txt', 'b\n')
    await r.git(['add', '-A'])

    await unstage(r.repo, ['a.txt'])
    expect(await r.git(['ls-files'])).toBe('dir/b.txt\n')
    expect(await r.read('a.txt')).toBe('a\n')

    await unstageAll(r.repo)
    expect(await r.git(['ls-files'])).toBe('')
    expect(await status(r)).toEqual(['?? a.txt', '?? dir/b.txt'])
  })

  it('unstages a staged deletion without bringing the file back', async () => {
    const r = await seeded()
    await r.remove('a.txt')
    await r.git(['add', '-A'])
    await unstage(r.repo, ['a.txt'])
    expect(await status(r)).toEqual([' D a.txt'])
    expect(await r.exists('a.txt')).toBe(false)
  })

  it('unstageAll resets the whole index to HEAD', async () => {
    const r = await seeded()
    await r.write('a.txt', 'changed\n')
    await r.write('new.txt', 'new\n')
    await r.git(['add', '-A'])
    await unstageAll(r.repo)
    expect(await status(r)).toEqual([' M a.txt', '?? new.txt'])
    expect(await r.git(['diff', '--cached', '--name-only'])).toBe('')
  })

  it('resolves unmerged paths in the index without touching the working tree', async () => {
    const r = await createTempRepo()
    await conflict(r)
    const markers = await r.read('both.txt')
    await unstageAll(r.repo)
    expect(await status(r)).toEqual([' M both.txt'])
    expect(await r.read('both.txt')).toBe(markers)
    expect(await r.git(['ls-files', '-u'])).toBe('')
  })
})

describe('discard', () => {
  it('restores tracked files, deletes untracked ones and skips ignored files', async () => {
    const r = await seeded()
    await r.write('.gitignore', '*.log\n')
    await r.commit('ignore')
    await r.write('a.txt', 'changed\n')
    await r.remove('dir/d.txt')
    await r.write('untracked.txt', 'throw away\n')
    await r.write('debug.log', 'ignored\n')

    await discard(r.repo, ['a.txt', 'dir/d.txt', 'untracked.txt', 'debug.log'])
    expect(await r.read('a.txt')).toBe('one\n')
    expect(await r.read('dir/d.txt')).toBe('deep\n')
    expect(await r.exists('untracked.txt')).toBe(false)
    expect(await r.read('debug.log')).toBe('ignored\n')
    expect(await status(r)).toEqual([])
  })

  it('handles tracked and untracked paths in one call', async () => {
    const r = await seeded()
    await r.write('a.txt', 'changed\n')
    await r.write('untracked.txt', 'throw away\n')
    await discard(r.repo, ['untracked.txt', 'a.txt'])
    expect(await r.read('a.txt')).toBe('one\n')
    expect(await r.exists('untracked.txt')).toBe(false)
    expect(await status(r)).toEqual([])
  })

  it('restores a tracked file to its staged content, not to HEAD', async () => {
    const r = await seeded()
    await r.write('a.txt', 'staged\n')
    await r.git(['add', 'a.txt'])
    await r.write('a.txt', 'later\n')
    await discard(r.repo, ['a.txt'])
    expect(await r.read('a.txt')).toBe('staged\n')
    expect(await status(r)).toEqual(['M  a.txt'])
  })

  it('takes a directory as pathspec and leaves ignored files inside it', async () => {
    const r = await seeded()
    await r.write('.gitignore', '*.log\n')
    await r.write('dir/d.txt', 'changed\n')
    await r.write('dir/u.txt', 'untracked\n')
    await r.write('dir/keep.log', 'ignored\n')
    await discard(r.repo, ['dir'])
    expect(await r.read('dir/d.txt')).toBe('deep\n')
    expect(await r.exists('dir/u.txt')).toBe(false)
    expect(await r.read('dir/keep.log')).toBe('ignored\n')
    expect(await status(r)).toEqual(['?? .gitignore'])
  })

  it('is a no-op for an unchanged or unknown path', async () => {
    const r = await seeded()
    const before = await fs.stat(path.join(r.dir, 'a.txt'))
    await discard(r.repo, ['a.txt', 'never-existed.txt'])
    const after = await fs.stat(path.join(r.dir, 'a.txt'))
    expect(after.mtimeMs).toBe(before.mtimeMs)
    expect(await status(r)).toEqual([])
  })

  it('restores the conflict markers of a conflicted file and keeps it unmerged', async () => {
    const r = await createTempRepo()
    await conflict(r)
    expect(await r.read('both.txt')).toContain('<<<<<<< HEAD')
    await r.write('both.txt', 'my resolution\n')
    await discard(r.repo, ['both.txt'])
    // Regenerated from the index, so the sides are labelled ours/theirs as in `git checkout -m`.
    expect(await r.read('both.txt')).toBe('line1\n<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs\nline3\n')
    expect(await status(r)).toEqual(['UD deleted.txt', 'UU both.txt'])
  })

  it('restores a modify/delete conflict from the side that still exists', async () => {
    const r = await createTempRepo()
    await conflict(r)
    await r.write('deleted.txt', 'edited\n')
    await discard(r.repo, ['deleted.txt'])
    expect(await r.read('deleted.txt')).toBe('changed here\n')
    expect(await status(r)).toEqual(['UD deleted.txt', 'UU both.txt'])
  })
})

describe('discardAll', () => {
  it('resets every tracked file and removes every untracked file except ignored ones', async () => {
    const r = await seeded()
    await r.write('.gitignore', '*.log\n')
    await r.commit('ignore')
    await r.write('a.txt', 'changed\n')
    await r.remove('dir/d.txt')
    await r.write('dir/u.txt', 'untracked\n')
    await r.write('build/out.txt', 'untracked\n')
    await r.write('debug.log', 'ignored\n')

    await discardAll(r.repo)
    expect(await r.read('a.txt')).toBe('one\n')
    expect(await r.read('dir/d.txt')).toBe('deep\n')
    expect(await r.exists('dir/u.txt')).toBe(false)
    expect(await r.exists('build')).toBe(false)
    expect(await r.read('debug.log')).toBe('ignored\n')
    expect(await status(r)).toEqual([])
  })

  it('works while a merge is conflicted', async () => {
    const r = await createTempRepo()
    await conflict(r)
    await r.write('clean.txt', 'changed during the conflict\n')
    await r.write('untracked.txt', 'new\n')
    await discardAll(r.repo)
    expect(await r.read('clean.txt')).toBe('clean\n')
    expect(await r.exists('untracked.txt')).toBe(false)
    expect(await r.read('deleted.txt')).toBe('changed here\n')
    expect((await r.read('both.txt')).split('\n')[1]).toBe('<<<<<<< ours')
    expect(await status(r)).toEqual(['UD deleted.txt', 'UU both.txt'])
  })

  it('only removes untracked files on an unborn branch', async () => {
    const r = await createTempRepo()
    await r.write('staged.txt', 'staged\n')
    await r.git(['add', 'staged.txt'])
    await r.write('staged.txt', 'edited later\n')
    await r.write('untracked.txt', 'new\n')
    await discardAll(r.repo)
    expect(await r.read('staged.txt')).toBe('staged\n')
    expect(await r.exists('untracked.txt')).toBe(false)
    expect(await status(r)).toEqual(['A  staged.txt'])
  })

  it('clears untracked files from a repository that has never staged anything', async () => {
    const r = await createTempRepo()
    await r.write('untracked.txt', 'new\n')
    await r.write('nested/dir/file.txt', 'new\n')
    await discardAll(r.repo)
    expect(await r.exists('untracked.txt')).toBe(false)
    expect(await r.exists('nested')).toBe(false)
  })

  it('preserves staged-only files and the staged half of partially staged files by default', async () => {
    const r = await seeded()
    await r.write('a.txt', 'staged\n')
    await r.git(['add', 'a.txt'])
    await r.write('a.txt', 'unstaged\n')
    await r.write('added.txt', 'new staged\n')
    await r.git(['add', 'added.txt'])
    await r.remove('dir/d.txt')
    await r.git(['add', 'dir/d.txt'])
    await r.write('untracked.txt', 'throw away\n')

    await discardAll(r.repo)
    expect(await r.read('a.txt')).toBe('staged\n')
    expect(await r.read('added.txt')).toBe('new staged\n')
    expect(await r.exists('dir/d.txt')).toBe(false)
    expect(await r.exists('untracked.txt')).toBe(false)
    expect(await status(r)).toEqual(['A  added.txt', 'D  dir/d.txt', 'M  a.txt'])
  })

  it('discards staged and unstaged changes (including renames and partially staged files) with includeStaged: true while keeping ignored files', async () => {
    const r = await seeded()
    await r.write('.gitignore', '*.log\n')
    await r.write('old.txt', 'original\n')
    await r.commit('setup')

    await r.write('a.txt', 'staged\n')
    await r.git(['add', 'a.txt'])
    await r.write('a.txt', 'unstaged\n')
    await r.write('added.txt', 'new staged\n')
    await r.git(['add', 'added.txt'])
    await r.remove('dir/d.txt')
    await r.git(['add', 'dir/d.txt'])
    await r.git(['mv', 'old.txt', 'renamed.txt'])
    await r.write('untracked.txt', 'throw away\n')
    await r.write('debug.log', 'ignored\n')

    await discardAll(r.repo, { includeStaged: true })
    expect(await r.read('a.txt')).toBe('one\n')
    expect(await r.read('dir/d.txt')).toBe('deep\n')
    expect(await r.read('old.txt')).toBe('original\n')
    expect(await r.exists('renamed.txt')).toBe(false)
    expect(await r.exists('added.txt')).toBe(false)
    expect(await r.exists('untracked.txt')).toBe(false)
    expect(await r.read('debug.log')).toBe('ignored\n')
    expect(await status(r)).toEqual([])
  })

  it('discards staged and untracked files on an unborn branch with includeStaged: true', async () => {
    const r = await createTempRepo()
    await r.write('staged.txt', 'staged\n')
    await r.git(['add', 'staged.txt'])
    await r.write('staged.txt', 'edited later\n')
    await r.write('untracked.txt', 'new\n')

    await discardAll(r.repo, { includeStaged: true })
    expect(await r.exists('staged.txt')).toBe(false)
    expect(await r.exists('untracked.txt')).toBe(false)
    expect(await status(r)).toEqual([])
  })

  it('preserves unmerged conflict entries while discarding non-conflicted staged and unstaged changes with includeStaged: true', async () => {
    const r = await createTempRepo()
    await conflict(r)
    await r.write('clean.txt', 'staged change\n')
    await r.git(['add', 'clean.txt'])
    await r.write('staged-new.txt', 'new staged\n')
    await r.git(['add', 'staged-new.txt'])
    await r.write('untracked.txt', 'new\n')

    await discardAll(r.repo, { includeStaged: true })
    expect(await r.read('clean.txt')).toBe('clean\n')
    expect(await r.exists('staged-new.txt')).toBe(false)
    expect(await r.exists('untracked.txt')).toBe(false)
    expect(await r.read('deleted.txt')).toBe('changed here\n')
    expect((await r.read('both.txt')).split('\n')[1]).toBe('<<<<<<< ours')
    expect(await status(r)).toEqual(['UD deleted.txt', 'UU both.txt'])
  })
})

describe('discard with includeStaged', () => {
  it('discards staged and unstaged changes for selected paths (including staged renames) while leaving other files untouched', async () => {
    const r = await seeded()
    await r.write('old.txt', 'original\n')
    await r.write('keep-staged.txt', 'keep\n')
    await r.commit('setup')

    await r.write('a.txt', 'staged\n')
    await r.git(['add', 'a.txt'])
    await r.write('a.txt', 'unstaged\n')
    await r.git(['mv', 'old.txt', 'renamed.txt'])
    await r.write('keep-staged.txt', 'keep staged\n')
    await r.git(['add', 'keep-staged.txt'])
    await r.write('keep-unstaged.txt', 'keep unstaged\n')

    await discard(r.repo, ['a.txt', 'renamed.txt', 'old.txt'], { includeStaged: true })
    expect(await r.read('a.txt')).toBe('one\n')
    expect(await r.read('old.txt')).toBe('original\n')
    expect(await r.exists('renamed.txt')).toBe(false)
    expect(await r.read('keep-staged.txt')).toBe('keep staged\n')
    expect(await r.read('keep-unstaged.txt')).toBe('keep unstaged\n')
    expect(await status(r)).toEqual(['?? keep-unstaged.txt', 'M  keep-staged.txt'])
  })
})

/** The diff of turning `file` into `next`, with the working tree put back as it was. */
async function pendingPatch(r: TestRepo, file: string, next: string, diffArgs: string[] = []): Promise<string> {
  const before = await r.read(file)
  await r.write(file, next)
  const patch = await r.git(['diff', ...diffArgs, '--', file])
  await r.write(file, before)
  return patch
}

describe('applyPatch', () => {
  it('applies to the working tree only', async () => {
    const r = await seeded()
    const patch = await pendingPatch(r, 'a.txt', 'patched\n')
    await expect(applyPatch(r.repo, patch)).resolves.toBe(true)
    expect(await r.read('a.txt')).toBe('patched\n')
    expect(await status(r)).toEqual([' M a.txt'])
  })

  it('applies to the index only with cached', async () => {
    const r = await seeded()
    const patch = await pendingPatch(r, 'a.txt', 'patched\n')
    await applyPatch(r.repo, patch, { cached: true })
    expect(await r.read('a.txt')).toBe('one\n')
    expect(await r.git(['show', ':a.txt'])).toBe('patched\n')
    expect(await status(r)).toEqual(['MM a.txt'])
  })

  it('un-applies with reverse', async () => {
    const r = await seeded()
    const patch = await pendingPatch(r, 'a.txt', 'patched\n')
    await r.write('a.txt', 'patched\n')
    await applyPatch(r.repo, patch, { reverse: true })
    expect(await r.read('a.txt')).toBe('one\n')
    expect(await status(r)).toEqual([])
  })

  it('applies zero-context patches, as produced for hunk staging', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', ['one', 'two', 'three', 'four', 'five', 'six', 'seven'].join('\n') + '\n')
    await r.commit('first')
    const patch = await pendingPatch(r, 'a.txt', ['one', '2', 'three', 'four', 'five', 'six', 'SEVEN'].join('\n') + '\n', ['-U0'])
    expect(patch).not.toContain('@@ -1,7 +1,7 @@')
    await applyPatch(r.repo, patch)
    expect(await r.read('a.txt')).toBe(['one', '2', 'three', 'four', 'five', 'six', 'SEVEN'].join('\n') + '\n')
  })

  it('check reports whether the patch applies without changing anything', async () => {
    const r = await seeded()
    const patch = await pendingPatch(r, 'a.txt', 'patched\n')
    await expect(applyPatch(r.repo, patch, { check: true })).resolves.toBe(true)
    expect(await r.read('a.txt')).toBe('one\n')

    await r.write('a.txt', 'something else\n')
    await expect(applyPatch(r.repo, patch, { check: true })).resolves.toBe(false)
    await expect(applyPatch(r.repo, 'not a patch at all\n', { check: true })).resolves.toBe(false)
    expect(await r.read('a.txt')).toBe('something else\n')

    const cachedPatch = await pendingPatch(r, 'dir/d.txt', 'patched\n')
    await r.write('dir/d.txt', 'patched\n')
    await r.git(['add', 'dir/d.txt'])
    expect(await applyPatch(r.repo, cachedPatch, { check: true, cached: true })).toBe(false)
  })

  it('rejects with a GitError when the patch does not apply', async () => {
    const r = await seeded()
    const patch = await pendingPatch(r, 'a.txt', 'patched\n')
    await r.write('a.txt', 'something else\n')
    await expect(applyPatch(r.repo, patch)).rejects.toBeInstanceOf(GitError)
    expect(await r.read('a.txt')).toBe('something else\n')
    await expect(applyPatch(r.repo, 'not a patch at all\n')).rejects.toBeInstanceOf(GitError)
  })

  it('stages part of an untracked file, with the mode it has in the working tree', async () => {
    const r = await seeded()
    await r.write('dir/new.sh', '#!/bin/sh\necho one\necho two\n')
    await fs.chmod(path.join(r.dir, 'dir/new.sh'), 0o755)
    const [file] = await diffUntracked(r.repo, 'dir/new.sh')
    // Only the second line is picked.
    const patch = buildHunkPatch(file, [0], [{ hunk: 0, lines: [1] }])

    expect(await applyPatch(r.repo, patch, { cached: true, check: true })).toBe(true)
    await applyPatch(r.repo, patch, { cached: true })
    expect(await r.git(['ls-files', '--stage', 'dir/new.sh'])).toMatch(/^100755 [0-9a-f]+ 0\tdir\/new\.sh\n$/)
    expect(await r.git(['show', ':dir/new.sh'])).toBe('echo one\n')
    // The working tree keeps the whole file.
    expect(await r.read('dir/new.sh')).toBe('#!/bin/sh\necho one\necho two\n')
  })
})
