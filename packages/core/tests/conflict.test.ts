import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { commit } from '../src/git/commit'
import { deleteConflictedFile, forgetRerere, getMergeStages, getRerereStatus, resolveConflict, takeConflictSide } from '../src/git/conflict'
import { setConfig } from '../src/git/config'
import { GitError } from '../src/git/repo'
import { createRepoTemplate, createTempRepo, type RepoTemplate, type TestRepo } from './helpers'

/** Trimmed git output, for comparisons. */
const out = (r: TestRepo, args: string[]): Promise<string> => r.git(args).then((text) => text.trimEnd())

/** The blob the index holds for `file` at stage 0, i.e. what is staged. */
const stagedBlob = async (r: TestRepo, file: string): Promise<string> => (await out(r, ['ls-files', '-s', '--', file])).split(' ')[1]

/**
 * Stop a merge of `theirs` into `main` with a conflict of every kind:
 * `both.txt` (content, in three stages), `added.txt` (added on both sides, no
 * base), `binary.bin`, `dir/nested.txt`, and `gone.txt` (deleted there, changed here).
 */
let conflictedTemplate: RepoTemplate | null = null

beforeAll(async () => {
  conflictedTemplate = await createRepoTemplate(async (r) => {
    await r.write('both.txt', 'line1\nbase\nline3\n')
    await r.write('dir/nested.txt', 'base\n')
    await r.write('binary.bin', 'bin\0base\n')
    await r.write('gone.txt', 'base\n')
    await r.write('clean.txt', 'untouched\n')
    await r.commit('base')

    await r.git(['checkout', '-q', '-b', 'theirs'])
    await r.write('both.txt', 'line1\ntheirs\nline3\n')
    await r.write('added.txt', 'from theirs\n')
    await r.write('dir/nested.txt', 'theirs\n')
    await r.write('binary.bin', 'bin\0theirs\n')
    await r.remove('gone.txt')
    await r.commit('theirs')

    await r.git(['checkout', '-q', 'main'])
    await r.write('both.txt', 'line1\nours\nline3\n')
    await r.write('added.txt', 'from ours\n')
    await r.write('dir/nested.txt', 'ours\n')
    await r.write('binary.bin', 'bin\0ours\n')
    await r.write('gone.txt', 'changed here\n')
    await r.commit('ours')
    await r.git(['merge', 'theirs']).catch(() => '')
    expect(await out(r, ['diff', '--name-only', '--diff-filter=U'])).toBe('added.txt\nbinary.bin\nboth.txt\ndir/nested.txt\ngone.txt')
  })
})

afterAll(async () => {
  await conflictedTemplate?.cleanup()
  conflictedTemplate = null
})

async function conflicted(): Promise<TestRepo> {
  return conflictedTemplate!.clone()
}

describe('getMergeStages', () => {
  it('returns the three sides and the marked-up working tree file', async () => {
    const r = conflictedTemplate!.template
    const stages = await getMergeStages(r.repo, 'both.txt')
    expect(stages).toEqual({
      base: 'line1\nbase\nline3\n',
      ours: 'line1\nours\nline3\n',
      theirs: 'line1\ntheirs\nline3\n',
      result: 'line1\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> theirs\nline3\n',
      binary: false,
    })
    expect(stages.result).toBe(await r.read('both.txt'))
  })

  it('returns null for a side the index does not have', async () => {
    const r = conflictedTemplate!.template
    expect(await getMergeStages(r.repo, 'added.txt')).toMatchObject({ base: null, ours: 'from ours\n', theirs: 'from theirs\n', binary: false })
  })

  it('reads the side that is missing when a file was deleted', async () => {
    const r = conflictedTemplate!.template
    // Deleted on the other branch: there is a base and ours, but no theirs.
    expect(await getMergeStages(r.repo, 'gone.txt')).toMatchObject({ base: 'base\n', ours: 'changed here\n', theirs: null })
  })

  it('works for a file in a directory', async () => {
    const r = conflictedTemplate!.template
    expect(await getMergeStages(r.repo, 'dir/nested.txt')).toMatchObject({ base: 'base\n', ours: 'ours\n', theirs: 'theirs\n' })
  })

  it('flags a binary file', async () => {
    const r = conflictedTemplate!.template
    const stages = await getMergeStages(r.repo, 'binary.bin')
    expect(stages.binary).toBe(true)
    expect(stages.base).toContain('\0')
    expect(stages.ours).toBe('bin\0ours\n')
    expect(stages.theirs).toBe('bin\0theirs\n')
    expect(stages.result).toContain('\0')
  })

  it('returns the working tree file as it is now, even after it was edited', async () => {
    const r = await conflicted()
    await r.write('both.txt', 'my resolution\n')
    expect((await getMergeStages(r.repo, 'both.txt')).result).toBe('my resolution\n')
    await r.remove('both.txt')
    expect((await getMergeStages(r.repo, 'both.txt')).result).toBe('')
  })

  it('returns no sides for a path that is not in conflict', async () => {
    const r = conflictedTemplate!.template
    expect(await getMergeStages(r.repo, 'clean.txt')).toEqual({ base: null, ours: null, theirs: null, result: 'untouched\n', binary: false })
    expect(await getMergeStages(r.repo, 'never-existed.txt')).toEqual({ base: null, ours: null, theirs: null, result: '', binary: false })
  })

  it('limits every side to maxBytes', async () => {
    const r = conflictedTemplate!.template
    const whole = 'line1\nours\nline3\n'
    expect(await getMergeStages(r.repo, 'both.txt', { maxBytes: 6 })).toMatchObject({
      base: 'line1\n',
      ours: 'line1\n',
      theirs: 'line1\n',
      result: 'line1\n',
    })
    const full = await getMergeStages(r.repo, 'both.txt', { maxBytes: whole.length })
    expect(full.ours).toBe(whole)
  })

  it('does not cut a multi-byte character in half', async () => {
    const r = await createTempRepo()
    await r.write('text.txt', 'ééé\n')
    await r.commit('base')
    await r.git(['checkout', '-q', '-b', 'theirs'])
    await r.write('text.txt', 'üüüüü\n')
    await r.commit('theirs')
    await r.git(['checkout', '-q', 'main'])
    await r.write('text.txt', 'ààààà\n')
    await r.commit('ours')
    await r.git(['merge', 'theirs']).catch(() => '')

    const stages = await getMergeStages(r.repo, 'text.txt', { maxBytes: 7 })
    expect(stages.ours).toBe('ààà')
    expect(stages.theirs).toBe('üüü')
    expect(stages.result).not.toContain('\uFFFD')
    for (const text of [stages.base, stages.ours, stages.theirs, stages.result]) {
      expect(Buffer.byteLength(text ?? '')).toBeLessThanOrEqual(7)
    }
  })
})

describe('resolveConflict', () => {
  it('writes the resolution to the working tree and stages it', async () => {
    const r = await conflicted()
    await resolveConflict(r.repo, 'both.txt', 'line1\nresolved\nline3\n')
    expect(await r.read('both.txt')).toBe('line1\nresolved\nline3\n')
    expect(await stagedBlob(r, 'both.txt')).toBe(await out(r, ['hash-object', 'both.txt']))
    expect(await out(r, ['ls-files', '-u', '--', 'both.txt'])).toBe('')
    expect(await out(r, ['status', '--porcelain', '--', 'both.txt'])).toBe('M  both.txt')
    // The other conflicts are untouched.
    expect(await out(r, ['diff', '--name-only', '--diff-filter=U'])).not.toContain('both.txt')
    expect(await r.read('added.txt')).toContain('<<<<<<<')
  })

  it('leaves the merge ready to commit once everything is resolved', async () => {
    const r = await conflicted()
    for (const file of ['both.txt', 'added.txt', 'dir/nested.txt', 'binary.bin', 'gone.txt']) {
      await resolveConflict(r.repo, file, 'resolved\n')
    }
    const sha = await commit(r.repo, { message: 'merged' })
    expect(await out(r, ['rev-parse', 'HEAD'])).toBe(sha)
    expect(await out(r, ['rev-list', '--parents', '-n', '1', 'HEAD'])).toContain(await out(r, ['rev-parse', 'main^']))
    expect(await out(r, ['show', 'HEAD:dir/nested.txt'])).toBe('resolved')
  })

  it('creates a missing directory for the file', async () => {
    const r = await conflicted()
    await resolveConflict(r.repo, 'new/dir/file.txt', 'content\n')
    expect(await r.read('new/dir/file.txt')).toBe('content\n')
    expect(await out(r, ['status', '--porcelain', '--', 'new'])).toBe('A  new/dir/file.txt')
  })

  it('writes the content exactly', async () => {
    const r = await conflicted()
    const content = 'no trailing newline'
    await resolveConflict(r.repo, 'both.txt', content)
    expect(await r.read('both.txt')).toBe(content)
    await resolveConflict(r.repo, 'both.txt', '')
    expect(await r.read('both.txt')).toBe('')
  })

  it('rejects a path outside the working tree', async () => {
    const r = await conflicted()
    const outside = path.join(r.dir, '..', `${path.basename(r.dir)}-outside.txt`)
    onTestFinished(() => fs.rm(outside, { force: true }))
    await expect(resolveConflict(r.repo, '../outside.txt', 'nope\n')).rejects.toThrow(/outside the repository/)
    await expect(resolveConflict(r.repo, outside, 'nope\n')).rejects.toThrow(/outside the repository/)
    await expect(fs.stat(outside)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('takeConflictSide', () => {
  it('takes ours and stages it', async () => {
    const r = await conflicted()
    await takeConflictSide(r.repo, 'both.txt', 'ours')
    expect(await r.read('both.txt')).toBe('line1\nours\nline3\n')
    expect(await stagedBlob(r, 'both.txt')).toBe(await out(r, ['rev-parse', 'main:both.txt']))
    expect(await out(r, ['ls-files', '-u', '--', 'both.txt'])).toBe('')
  })

  it('takes theirs and stages it', async () => {
    const r = await conflicted()
    await takeConflictSide(r.repo, 'both.txt', 'theirs')
    expect(await r.read('both.txt')).toBe('line1\ntheirs\nline3\n')
    expect(await stagedBlob(r, 'both.txt')).toBe(await out(r, ['rev-parse', 'theirs:both.txt']))
    expect(await out(r, ['status', '--porcelain', '--', 'both.txt'])).toBe('M  both.txt')
  })

  it('takes the base of both sides', async () => {
    const r = await conflicted()
    await takeConflictSide(r.repo, 'both.txt', 'base')
    expect(await r.read('both.txt')).toBe('line1\nbase\nline3\n')
    expect(await stagedBlob(r, 'both.txt')).toBe(await out(r, ['rev-parse', 'main~1:both.txt']))
    expect(await out(r, ['ls-files', '-u', '--', 'both.txt'])).toBe('')
  })

  it('works for an add/add conflict, which has no base', async () => {
    const ours = await conflicted()
    await takeConflictSide(ours.repo, 'added.txt', 'ours')
    expect(await ours.read('added.txt')).toBe('from ours\n')
    expect(await stagedBlob(ours, 'added.txt')).toBe(await out(ours, ['rev-parse', 'main:added.txt']))

    const theirs = await conflicted()
    await takeConflictSide(theirs.repo, 'added.txt', 'theirs')
    expect(await theirs.read('added.txt')).toBe('from theirs\n')
    expect(await stagedBlob(theirs, 'added.txt')).toBe(await out(theirs, ['rev-parse', 'theirs:added.txt']))
    expect(await out(theirs, ['ls-files', '-u', '--', 'added.txt'])).toBe('')
  })

  it('rejects taking the base of an add/add conflict', async () => {
    const r = await conflicted()
    await expect(takeConflictSide(r.repo, 'added.txt', 'base')).rejects.toBeInstanceOf(GitError)
    await expect(takeConflictSide(r.repo, 'added.txt', 'base')).rejects.toThrow(/stage 1/)
    expect(await out(r, ['ls-files', '-u', '--', 'added.txt'])).not.toBe('')
    expect(await r.read('added.txt')).toContain('<<<<<<<')
  })

  it('resolves the path, so the other sides are gone afterwards, as with git', async () => {
    const r = await conflicted()
    await takeConflictSide(r.repo, 'both.txt', 'ours')
    expect(await getMergeStages(r.repo, 'both.txt')).toMatchObject({ base: null, theirs: null })
    expect(await out(r, ['ls-files', '-s', '--', 'both.txt'])).toMatch(/^100644 [0-9a-f]{40} 0\tboth\.txt$/)
  })

  it('takes a binary side byte for byte', async () => {
    const r = await conflicted()
    await takeConflictSide(r.repo, 'binary.bin', 'theirs')
    expect(await fs.readFile(path.join(r.dir, 'binary.bin'))).toEqual(Buffer.from('bin\0theirs\n'))
    expect(await stagedBlob(r, 'binary.bin')).toBe(await out(r, ['rev-parse', 'theirs:binary.bin']))
  })

  it('takes the surviving side of a delete/modify conflict', async () => {
    const r = await conflicted()
    await takeConflictSide(r.repo, 'gone.txt', 'ours')
    expect(await r.read('gone.txt')).toBe('changed here\n')
    expect(await out(r, ['ls-files', '-u', '--', 'gone.txt'])).toBe('')
  })

  it('rejects a side that does not exist', async () => {
    const r = await conflicted()
    await expect(takeConflictSide(r.repo, 'gone.txt', 'theirs')).rejects.toBeInstanceOf(GitError)
    await expect(takeConflictSide(r.repo, 'gone.txt', 'theirs')).rejects.toThrow(/does not have their version/)
    expect(await r.exists('gone.txt')).toBe(true)
    expect(await out(r, ['ls-files', '-u', '--', 'gone.txt'])).not.toBe('')
    await expect(takeConflictSide(r.repo, 'never-existed.txt', 'ours')).rejects.toBeInstanceOf(GitError)
  })
})

describe('image stages, deleteConflictedFile, and git rerere', () => {
  it('includes stageShas and isImage for conflicted image files', async () => {
    const r = await createTempRepo()
    await r.write('logo.png', '\x89PNG\r\n\x1a\nbase\0')
    await r.commit('base')
    await r.git(['checkout', '-q', '-b', 'theirs'])
    await r.write('logo.png', '\x89PNG\r\n\x1a\ntheirs\0')
    await r.commit('theirs')
    await r.git(['checkout', '-q', 'main'])
    await r.write('logo.png', '\x89PNG\r\n\x1a\nours\0')
    await r.commit('ours')
    await r.git(['merge', 'theirs']).catch(() => '')

    const stages = await getMergeStages(r.repo, 'logo.png')
    expect(stages.binary).toBe(true)
    expect(stages.isImage).toBe(true)
    expect(stages.stageShas?.base).toMatch(/^[0-9a-f]{40}$/)
    expect(stages.stageShas?.ours).toMatch(/^[0-9a-f]{40}$/)
    expect(stages.stageShas?.theirs).toMatch(/^[0-9a-f]{40}$/)
  })

  it('resolves a modify/delete conflict by removing the file with deleteConflictedFile', async () => {
    const r = await conflicted()
    await deleteConflictedFile(r.repo, 'gone.txt')
    expect(await r.exists('gone.txt')).toBe(false)
    expect(await out(r, ['ls-files', '-u', '--', 'gone.txt'])).toBe('')
  })

  it('reports rerere pre-resolved files and restores markers with forgetRerere', async () => {
    const r = await createTempRepo()
    await setConfig(r.repo, 'rerere.enabled', 'true', { scope: 'local' })
    await r.write('app.txt', 'top\nbase\nbot\n')
    await r.commit('base')
    await r.git(['checkout', '-q', '-b', 'theirs'])
    await r.write('app.txt', 'top\ntheirs\nbot\n')
    await r.commit('theirs')
    await r.git(['checkout', '-q', 'main'])
    await r.write('app.txt', 'top\nours\nbot\n')
    await r.commit('ours')

    // First merge records the resolution when resolved & committed.
    await r.git(['merge', 'theirs']).catch(() => '')
    const initialRerere = await getRerereStatus(r.repo)
    expect(initialRerere.enabled).toBe(true)
    expect(initialRerere.remaining).toContain('app.txt')
    expect(initialRerere.resolved).toEqual([])

    await resolveConflict(r.repo, 'app.txt', 'top\nmerged\nbot\n')
    await commit(r.repo, { message: 'merged once' })

    // Reset back before the merge and merge again: rerere pre-resolves app.txt.
    await r.git(['reset', '--hard', 'HEAD~1'])
    await r.git(['merge', 'theirs']).catch(() => '')
    const replayed = await getRerereStatus(r.repo)
    expect(replayed.enabled).toBe(true)
    expect(replayed.resolved).toContain('app.txt')
    expect(replayed.remaining).not.toContain('app.txt')
    expect(await r.read('app.txt')).toBe('top\nmerged\nbot\n')

    await forgetRerere(r.repo, 'app.txt')
    expect(await r.read('app.txt')).toContain('<<<<<<<')
    const afterForget = await getRerereStatus(r.repo)
    expect(afterForget.resolved).not.toContain('app.txt')
  })
})
