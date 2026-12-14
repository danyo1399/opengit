import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { matchesBaseBranchPatterns } from '../src/git/conflictPatterns'
import { abortOperation, checkTargetConflicts, cherryPick, continueOperation, getOperation, interactiveRebase, merge, previewMerge, reset, revert, skipCommit, unmerged } from '../src/git/integration'
import { GitError } from '../src/git/repo'
import { createRepoTemplate, createTempRepo, type RepoTemplate, type TestRepo } from './helpers'

/** Trimmed git output, for comparisons. */
const out = (r: TestRepo, args: string[]): Promise<string> => r.git(args).then((text) => text.trimEnd())

const head = (r: TestRepo): Promise<string> => out(r, ['rev-parse', 'HEAD'])

/** Subjects of the newest `count` commits, newest first. */
const subjects = (r: TestRepo, count: number): Promise<string[]> => out(r, ['log', '--format=%s', `-${count}`]).then((text) => text.split('\n'))

const status = (r: TestRepo): Promise<string> => out(r, ['status', '--porcelain', '--untracked-files=all'])

const stashList = (r: TestRepo): Promise<string> => out(r, ['stash', 'list'])

/** A private directory next to the test repository, removed when the test finishes. */
async function scratchDir(r: TestRepo, prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(r.dir, '..', `${prefix}-`))
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

interface Fixture {
  r: TestRepo
  base: string
  one: string
  two: string
  three: string
  four: string
  /** base + a commit that rewrites the first line of `f.txt`, like `one` does. */
  onto: string
  /** main + one commit of its own. */
  feature: string
  /** base + one commit of its own. */
  side: string
}

/**
 * main = base <- one <- two <- three <- four. `one` rewrites the first line of
 * `f.txt` and adds `a.txt`; the others each add one file of their own, so they
 * replay in any order. `onto` rewrites the same line of `f.txt`, so replaying
 * `one` onto it conflicts, and so does merging `main` into it. The last line of
 * `f.txt` is never committed, so a local change there is separated from the
 * others by an unchanged line and can be merged back without a conflict.
 */
let fixtureTemplate: RepoTemplate<Omit<Fixture, 'r'>> | null = null

beforeAll(async () => {
  fixtureTemplate = await createRepoTemplate(async (r) => {
    await r.write('base.txt', 'base\n')
    await r.write('f.txt', 'line1\nline2\nline3\n')
    const base = await r.commit('base')
    await r.write('f.txt', 'one\nline2\nline3\n')
    await r.write('a.txt', 'a\n')
    const one = await r.commit('one')
    await r.write('b.txt', 'b\n')
    const two = await r.commit('two')
    await r.write('c.txt', 'c\n')
    const three = await r.commit('three')
    await r.write('d.txt', 'd\n')
    const four = await r.commit('four')
    await r.git(['checkout', '-q', '-b', 'onto', base])
    await r.write('f.txt', 'ONTO\nline2\nline3\n')
    const onto = await r.commit('ontowork')
    await r.git(['checkout', '-q', '-b', 'side', base])
    await r.write('s.txt', 's\n')
    const side = await r.commit('side work')
    await r.git(['checkout', '-q', '-b', 'feature', four])
    await r.write('feat.txt', 'feat\n')
    const feature = await r.commit('feature work')
    await r.git(['checkout', '-q', 'main'])
    return { base, one, two, three, four, onto, feature, side }
  })
})

afterAll(async () => {
  await fixtureTemplate?.cleanup()
  fixtureTemplate = null
})

async function fixture(): Promise<Fixture> {
  const r = await fixtureTemplate!.clone()
  return { r, ...fixtureTemplate!.data }
}

describe('merge', () => {
  it('fast-forwards to a descendant without creating a commit', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', '-b', 'behind', f.three])
    expect(await merge(f.r.repo, { ref: 'main' })).toEqual({ result: 'fast-forwarded', status: 'clean', conflicted: [] })
    expect(await head(f.r)).toBe(f.four)
    expect(await subjects(f.r, 4)).toEqual(['four', 'three', 'two', 'one'])
    expect(await status(f.r)).toBe('')
  })

  it('reports an ancestor as already up to date and leaves everything alone', async () => {
    const f = await fixture()
    expect(await merge(f.r.repo, { ref: f.three })).toEqual({ result: 'already-up-to-date', status: 'noop', conflicted: [] })
    expect(await head(f.r)).toBe(f.four)
    expect(await out(f.r, ['log', '--format=%s', '-4'])).toBe('four\nthree\ntwo\none')
  })

  it('creates a merge commit and reports its sha', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    expect(await merge(f.r.repo, { ref: 'main' })).toEqual({ result: 'merged', status: 'clean', sha: await head(f.r), conflicted: [] })
    expect(await out(f.r, ['log', '-1', '--format=%P'])).toBe(`${f.side} ${f.four}`)
    expect(await out(f.r, ['log', '-1', '--format=%s'])).toBe("Merge branch 'main' into side")
    expect(await f.r.read('s.txt')).toBe('s\n')
    expect(await f.r.read('d.txt')).toBe('d\n')
    expect(await status(f.r)).toBe('')
  })

  it('creates a merge commit where a fast-forward was possible with noFf', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', '-b', 'behind', f.three])
    expect(await merge(f.r.repo, { ref: 'main', noFf: true })).toMatchObject({ result: 'merged', status: 'clean' })
    expect(await out(f.r, ['log', '-1', '--format=%P'])).toBe(`${f.three} ${f.four}`)
    // Without it the same merge is a fast-forward.
    await f.r.git(['reset', '-q', '--hard', 'HEAD~1'])
    expect(await merge(f.r.repo, { ref: 'main' })).toMatchObject({ result: 'fast-forwarded' })
    expect(await head(f.r)).toBe(f.four)
  })

  it('fast-forwards an ancestor with ffOnly instead of merging', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', '-b', 'behind', f.three])
    expect(await merge(f.r.repo, { ref: 'main', ffOnly: true })).toMatchObject({ result: 'fast-forwarded' })
    expect(await head(f.r)).toBe(f.four)
  })

  it('refuses a ff-only merge of a diverged branch without changing anything', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    await expect(merge(f.r.repo, { ref: 'main', ffOnly: true })).rejects.toThrow(/Not possible to fast-forward/)
    expect(await head(f.r)).toBe(f.side)
    expect(await subjects(f.r, 2)).toEqual(['side work', 'base'])
  })

  it('uses the given message', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    await merge(f.r.repo, { ref: 'main', message: 'Bring in main\n\nwith a body' })
    expect(await out(f.r, ['log', '-1', '--format=%B'])).toBe('Bring in main\n\nwith a body')
  })

  it('returns the conflicts instead of throwing, and git is left mid-merge', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    expect(await merge(f.r.repo, { ref: 'main' })).toEqual({ result: 'conflicts', status: 'conflicts', conflicted: ['f.txt'] })
    // The added files are staged; only f.txt is left unmerged, with all three of its stages in the index.
    expect(await status(f.r)).toContain('UU f.txt')
    expect(await f.r.read('f.txt')).toContain('<<<<<<<')
    expect((await out(f.r, ['ls-files', '-u'])).split('\n').map((line) => line.split('\t')[1])).toEqual(['f.txt', 'f.txt', 'f.txt'])
    expect(await out(f.r, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).toBe(f.four)
    expect(await head(f.r)).toBe(f.onto)
    await f.r.git(['merge', '--abort'])
    expect(await status(f.r)).toBe('')
  })

  it('resolves conflicts with a strategy option', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    expect(await merge(f.r.repo, { ref: 'main', strategyOption: 'ours' })).toMatchObject({ result: 'merged', status: 'clean' })
    expect(await f.r.read('f.txt')).toBe('ONTO\nline2\nline3\n')
    expect(await f.r.exists('a.txt')).toBe(true)
  })

  it('reports unrelated histories, which git refuses, as having no merge base', async () => {
    const f = await fixture()
    const other = await createTempRepo()
    await other.write('other.txt', 'other\n')
    await other.commit('unrelated')
    await f.r.git(['fetch', '-q', other.dir, 'main:refs/heads/unrelated'])
    expect(await merge(f.r.repo, { ref: 'unrelated' })).toEqual({ result: 'no-merge-base', status: 'noop', conflicted: [] })
    expect(await head(f.r)).toBe(f.four)
    expect(await f.r.exists('.git/MERGE_HEAD')).toBe(false)
    expect(await status(f.r)).toBe('')
  })

  it('propagates git\'s refusal when local changes would be overwritten', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    await f.r.write('f.txt', 'line1\nline2\ndirty\n')
    const promise = merge(f.r.repo, { ref: 'main' })
    await expect(promise).rejects.toBeInstanceOf(GitError)
    await expect(promise).rejects.toThrow(/would be overwritten by merge/)
    expect(await f.r.read('f.txt')).toBe('line1\nline2\ndirty\n')
    expect(await head(f.r)).toBe(f.side)
    expect(await f.r.exists('.git/MERGE_HEAD')).toBe(false)
  })

  it('stashes local changes around the merge with autostash', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    await f.r.write('f.txt', 'line1\nline2\ndirty\n')
    expect(await merge(f.r.repo, { ref: 'main', autostash: true })).toMatchObject({ result: 'merged', status: 'clean' })
    expect(await head(f.r)).not.toBe(f.side)
    // The merged first line comes from main, the local last line survives.
    expect(await f.r.read('f.txt')).toBe('one\nline2\ndirty\n')
    expect(await stashList(f.r)).toBe('')
  })

  it('reports local changes that conflict on their way back from an autostash', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    // `one`, which the merge brings in, changes the same first line as this local change.
    await f.r.write('f.txt', 'dirty\nline2\nline3\n')
    expect(await merge(f.r.repo, { ref: 'main', autostash: true })).toMatchObject({
      result: 'merged',
      status: 'clean',
      conflicted: ['f.txt'],
      stashConflicts: true,
    })
    // The merge itself is committed, and nothing is left to continue or abort.
    expect(await out(f.r, ['log', '-1', '--format=%P'])).toBe(`${f.side} ${f.four}`)
    expect(await getOperation(f.r.repo)).toBeNull()
    expect(await status(f.r)).toContain('UU f.txt')
    expect(await stashList(f.r)).toMatch(/autostash$/)
  })

  it('leaves the merge staged without committing with noCommit', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    expect(await merge(f.r.repo, { ref: 'main', noCommit: true })).toEqual({ result: 'merged', status: 'clean', conflicted: [] })
    expect(await head(f.r)).toBe(f.side)
    expect(await status(f.r)).not.toContain('UU')
    expect(await out(f.r, ['diff', '--cached', '--name-only'])).toContain('d.txt')
    expect(await out(f.r, ['rev-parse', 'MERGE_HEAD'])).toBe(f.four)
    expect(await getOperation(f.r.repo)).toMatchObject({ type: 'merge', heads: [f.four] })
  })

  it('stages the combined changes of a squash merge without a merge in progress', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    expect(await merge(f.r.repo, { ref: 'main', squash: true })).toEqual({ result: 'merged', status: 'clean', conflicted: [] })
    expect(await head(f.r)).toBe(f.side)
    expect(await out(f.r, ['diff', '--cached', '--name-only'])).toContain('d.txt')
    expect(await f.r.exists('.git/SQUASH_MSG')).toBe(true)
    expect(await f.r.exists('.git/MERGE_HEAD')).toBe(false)
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('reports a squash merge of an ancestor as already up to date', async () => {
    const f = await fixture()
    expect(await merge(f.r.repo, { ref: f.three, squash: true })).toEqual({ result: 'already-up-to-date', status: 'noop', conflicted: [] })
    expect(await out(f.r, ['diff', '--cached', '--name-only'])).toBe('')
    expect(await f.r.exists('.git/SQUASH_MSG')).toBe(false)
  })

  it('does not mistake the squash message left by an earlier merge for a merge that just happened', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    expect(await merge(f.r.repo, { ref: 'main', squash: true })).toMatchObject({ result: 'merged' })
    // git leaves SQUASH_MSG behind until the next commit.
    expect(await f.r.exists('.git/SQUASH_MSG')).toBe(true)
    expect(await merge(f.r.repo, { ref: f.base })).toEqual({ result: 'already-up-to-date', status: 'noop', conflicted: [] })
    expect(await head(f.r)).toBe(f.side)
  })

  it('rejects an unknown ref without starting a merge', async () => {
    const f = await fixture()
    await expect(merge(f.r.repo, { ref: 'nosuchbranch' })).rejects.toThrow(/not something we can merge/)
    expect(await head(f.r)).toBe(f.four)
    expect(await f.r.exists('.git/MERGE_HEAD')).toBe(false)
  })
})

describe('previewMerge', () => {
  it('predicts a clean merge', async () => {
    const f = await fixture()
    expect(await previewMerge(f.r.repo, 'feature')).toEqual({ clean: true, conflicted: [] })
    await f.r.git(['checkout', '-q', 'side'])
    expect(await previewMerge(f.r.repo, 'main')).toEqual({ clean: true, conflicted: [] })
  })

  it('predicts the conflicted paths', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    expect(await previewMerge(f.r.repo, 'main')).toEqual({ clean: false, conflicted: ['f.txt'] })
  })

  it('predicts several conflicts, including a path with spaces', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', '-b', 'other', f.base])
    await f.r.write('two words.txt', 'theirs\n')
    await f.r.write('g.txt', 'theirs\n')
    await f.r.commit('other adds')
    const other = await head(f.r)
    await f.r.git(['checkout', '-q', 'main'])
    await f.r.write('two words.txt', 'ours\n')
    await f.r.write('g.txt', 'ours\n')
    await f.r.commit('main adds too')
    expect(await previewMerge(f.r.repo, other)).toEqual({ clean: false, conflicted: ['g.txt', 'two words.txt'] })
  })

  it('makes no prediction for unrelated histories or an unknown ref', async () => {
    const f = await fixture()
    const other = await createTempRepo()
    await other.write('other.txt', 'other\n')
    await other.commit('unrelated')
    await f.r.git(['fetch', '-q', other.dir, 'main:refs/heads/unrelated'])
    expect(await previewMerge(f.r.repo, 'unrelated')).toEqual({ clean: false, conflicted: [] })
    expect(await previewMerge(f.r.repo, 'nosuchbranch')).toEqual({ clean: false, conflicted: [] })
  })

  it('leaves the working tree, the index and every ref untouched', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await f.r.write('dirty.txt', 'local\n')
    const refs = ['for-each-ref', '--format=%(refname) %(objectname)'] as const
    const before = {
      head: await head(f.r),
      status: await status(f.r),
      refs: await out(f.r, [...refs]),
      index: (await fs.readFile(path.join(f.r.dir, '.git', 'index'))).toString('base64'),
    }
    expect(await previewMerge(f.r.repo, 'main')).toEqual({ clean: false, conflicted: ['f.txt'] })
    expect(await head(f.r)).toBe(before.head)
    expect(await status(f.r)).toBe(before.status)
    expect(await out(f.r, [...refs])).toBe(before.refs)
    expect((await fs.readFile(path.join(f.r.dir, '.git', 'index'))).toString('base64')).toBe(before.index)
    expect(await f.r.read('f.txt')).toBe('ONTO\nline2\nline3\n')
    expect(await getOperation(f.r.repo)).toBeNull()
  })
})

describe('checkTargetConflicts', () => {
  it('reports conflicts against a diverging target branch, clean when none, and null when detached or merging', async () => {
    const f = await fixture()
    // On `onto`, main has diverged and modified f.txt differently.
    await f.r.git(['checkout', '-q', 'onto'])
    expect(await checkTargetConflicts(f.r.repo, 'refs/heads/main')).toEqual({
      targetRef: 'refs/heads/main',
      targetName: 'main',
      behind: 4,
      conflicted: ['f.txt'],
    })

    // On `side`, merging `main` is clean.
    await f.r.git(['checkout', '-q', 'side'])
    expect(await checkTargetConflicts(f.r.repo, 'refs/heads/main')).toEqual({
      targetRef: 'refs/heads/main',
      targetName: 'main',
      behind: 4,
      conflicted: [],
    })

    // On `main`, checking `main` is up to date (behind 0).
    await f.r.git(['checkout', '-q', 'main'])
    expect(await checkTargetConflicts(f.r.repo, 'refs/heads/main')).toEqual({
      targetRef: 'refs/heads/main',
      targetName: 'main',
      behind: 0,
      conflicted: [],
    })

    // Detached HEAD returns null.
    await f.r.git(['checkout', '-q', '--detach', f.base])
    expect(await checkTargetConflicts(f.r.repo, 'refs/heads/main')).toBeNull()

    // Active merge operation returns null.
    await f.r.git(['checkout', '-q', 'onto'])
    await merge(f.r.repo, { ref: 'main' })
    expect(await checkTargetConflicts(f.r.repo, 'refs/heads/main')).toBeNull()
  })

  it('evaluates base-branch glob patterns and exclusion precedence', () => {
    expect(matchesBaseBranchPatterns('origin/main', ['**'])).toBe(true)
    expect(matchesBaseBranchPatterns('origin/feature/abc', ['**'])).toBe(true)
    expect(matchesBaseBranchPatterns('origin/main', ['origin/main'])).toBe(true)
    expect(matchesBaseBranchPatterns('origin/other', ['origin/main'])).toBe(false)
    expect(matchesBaseBranchPatterns('origin/feature/foo', ['origin/**'])).toBe(true)
    expect(matchesBaseBranchPatterns('upstream/main', ['origin/**'])).toBe(false)
    expect(matchesBaseBranchPatterns('origin/feature/foo', ['origin/feature/**'])).toBe(true)
    expect(matchesBaseBranchPatterns('origin/fix/foo', ['origin/feature/**'])).toBe(false)
    expect(matchesBaseBranchPatterns('origin/abc', ['!origin/abc'])).toBe(false)
    expect(matchesBaseBranchPatterns('origin/main', ['!origin/abc'])).toBe(true)
    expect(matchesBaseBranchPatterns('origin/abc', ['origin/**', '!origin/abc'])).toBe(false)
    expect(matchesBaseBranchPatterns('origin/abc', ['!origin/abc', 'origin/**'])).toBe(true)
    expect(matchesBaseBranchPatterns('origin/main', ['!origin/**'])).toBe(false)
    expect(matchesBaseBranchPatterns('origin/main', [])).toBe(false)
  })

  it('supports remote exclusion, multi-remote fallback, explicit positive patterns, and PR target override', async () => {
    const originBare = await createTempRepo({ bare: true })
    const upstreamBare = await createTempRepo({ bare: true })
    const r = await createTempRepo()

    await r.git(['remote', 'add', 'origin', originBare.dir])
    await r.git(['remote', 'add', 'upstream', upstreamBare.dir])

    await r.write('shared.txt', 'base\n')
    await r.commit('base', '2026-11-01T10:00:00Z')
    await r.git(['push', '-u', 'origin', 'main'])
    await r.git(['push', 'upstream', 'main'])

    // Branch off origin/main into feat/conflict and modify shared.txt.
    await r.git(['checkout', '-q', '-b', 'feat/conflict', 'origin/main'])
    await r.write('shared.txt', 'feat-change\n')
    await r.commit('feat change', '2026-11-02T10:00:00Z')

    // Advance origin/main with a conflicting change (and a separate develop branch on origin).
    await r.git(['checkout', '-q', 'main'])
    await r.write('shared.txt', 'origin-main-change\n')
    await r.commit('origin main change', '2026-11-03T10:00:00Z')
    await r.git(['push', 'origin', 'main'])

    await r.git(['checkout', '-q', '-b', 'release/v1', 'HEAD~1'])
    await r.write('shared.txt', 'release-v1-change\n')
    await r.commit('release v1 change', '2026-11-03T12:00:00Z')
    await r.git(['push', 'origin', 'release/v1'])

    // Advance upstream/main with a conflicting change too.
    await r.git(['checkout', '-q', '-b', 'upstream-main-tmp', 'HEAD~1'])
    await r.write('shared.txt', 'upstream-main-change\n')
    await r.commit('upstream main change', '2026-11-04T10:00:00Z')
    await r.git(['push', 'upstream', 'upstream-main-tmp:main'])
    await r.git(['fetch', 'origin'])
    await r.git(['fetch', 'upstream'])

    await r.git(['checkout', '-q', 'feat/conflict'])

    // Default pattern selects origin/main and populates targetRemote.
    expect(await checkTargetConflicts(r.repo, { baseBranchPatterns: ['**'] })).toEqual({
      targetRef: 'refs/remotes/origin/main',
      targetName: 'origin/main',
      targetRemote: 'origin',
      behind: 1,
      conflicted: ['shared.txt'],
    })

    // Excluding origin falls back to upstream/main, skipping local main because it tracks excluded origin/main.
    expect(await checkTargetConflicts(r.repo, { baseBranchPatterns: ['**', '!origin/**'] })).toEqual({
      targetRef: 'refs/remotes/upstream/main',
      targetName: 'upstream/main',
      targetRemote: 'upstream',
      behind: 1,
      conflicted: ['shared.txt'],
    })

    // Excluding both remotes returns null rather than falling back to local main tracking origin/main.
    expect(await checkTargetConflicts(r.repo, { baseBranchPatterns: ['**', '!origin/**', '!upstream/**'] })).toBeNull()

    // Explicit positive pattern selects matching branch.
    expect(await checkTargetConflicts(r.repo, { baseBranchPatterns: ['origin/release/**'] })).toEqual({
      targetRef: 'refs/remotes/origin/release/v1',
      targetName: 'origin/release/v1',
      targetRemote: 'origin',
      behind: 1,
      conflicted: ['shared.txt'],
    })

    // Pull request target branch overrides filtering rules even when excluded by baseBranchPatterns.
    expect(await checkTargetConflicts(r.repo, { baseBranchPatterns: ['!origin/**'], prBaseBranch: 'main' })).toEqual({
      targetRef: 'refs/remotes/origin/main',
      targetName: 'origin/main',
      targetRemote: 'origin',
      behind: 1,
      conflicted: ['shared.txt'],
    })
  })

  it('prioritizes opengit.defaultBranch override when allowed by baseBranchPatterns and falls back when excluded or stale', async () => {
    const r = await createTempRepo()
    const originDir = path.join(r.dir, '..', `${path.basename(r.dir)}-override-origin.git`)
    onTestFinished(() => fs.rm(originDir, { recursive: true, force: true }))
    await r.git(['init', '-q', '--bare', '-b', 'main', originDir])
    await r.git(['remote', 'add', 'origin', originDir])

    await r.write('shared.txt', 'base\n')
    await r.commit('base', '2026-11-01T10:00:00Z')
    await r.git(['push', '-q', '-u', 'origin', 'main'])
    await r.git(['remote', 'set-head', 'origin', 'main'])

    await r.git(['checkout', '-q', '-b', 'develop'])
    await r.write('shared.txt', 'develop-change\n')
    await r.commit('develop change', '2026-11-02T10:00:00Z')
    await r.git(['push', '-q', '-u', 'origin', 'develop'])

    await r.git(['checkout', '-q', '-b', 'feat/work', 'HEAD~1'])
    await r.write('shared.txt', 'feature-change\n')
    await r.commit('feature change', '2026-11-03T10:00:00Z')

    await r.git(['checkout', '-q', 'main'])
    await r.write('shared.txt', 'main-change\n')
    await r.commit('main change', '2026-11-04T10:00:00Z')
    await r.git(['push', '-q', 'origin', 'main'])

    await r.git(['checkout', '-q', 'feat/work'])
    await r.git(['config', '--local', 'opengit.defaultBranch', 'develop'])

    expect(await checkTargetConflicts(r.repo, { baseBranchPatterns: ['**'] })).toEqual({
      targetRef: 'refs/remotes/origin/develop',
      targetName: 'origin/develop',
      targetRemote: 'origin',
      behind: 1,
      conflicted: ['shared.txt'],
    })

    // Excluding origin/develop falls back cleanly to origin/main.
    expect(await checkTargetConflicts(r.repo, { baseBranchPatterns: ['**', '!origin/develop', '!develop'] })).toEqual({
      targetRef: 'refs/remotes/origin/main',
      targetName: 'origin/main',
      targetRemote: 'origin',
      behind: 1,
      conflicted: ['shared.txt'],
    })

    // Stale override falls back to origin/main.
    await r.git(['config', '--local', 'opengit.defaultBranch', 'missing-branch'])
    expect(await checkTargetConflicts(r.repo, { baseBranchPatterns: ['**'] })).toEqual({
      targetRef: 'refs/remotes/origin/main',
      targetName: 'origin/main',
      targetRemote: 'origin',
      behind: 1,
      conflicted: ['shared.txt'],
    })
  })
})

describe('interactiveRebase', () => {
  const pick = (sha: string) => ({ sha, action: 'pick' as const })

  it('replays the commits in the given order', async () => {
    const f = await fixture()
    expect(await interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.three), pick(f.one), pick(f.two)] })).toEqual({ status: 'clean', conflicted: [] })
    expect(await subjects(f.r, 4)).toEqual(['two', 'one', 'three', 'base'])
    expect(await out(f.r, ['ls-tree', '-r', '--name-only', 'HEAD'])).toBe('a.txt\nb.txt\nbase.txt\nc.txt\nf.txt')
    expect(await f.r.read('f.txt')).toBe('one\nline2\nline3\n')
    expect(await status(f.r)).toBe('')
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('stays on the branch and moves only that branch', async () => {
    const f = await fixture()
    await interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.one), pick(f.two), pick(f.three), pick(f.four)] })
    expect(await out(f.r, ['symbolic-ref', '--short', 'HEAD'])).toBe('main')
    expect(await subjects(f.r, 4)).toEqual(['four', 'three', 'two', 'one'])
    expect(await out(f.r, ['rev-parse', 'feature'])).toBe(f.feature)
  })

  it('rewords a commit with the given message, keeping its author and date', async () => {
    const f = await fixture()
    const author = await out(f.r, ['log', '-1', '--format=%an <%ae> %at', f.one])
    await interactiveRebase(f.r.repo, { onto: f.base, steps: [{ sha: f.one, action: 'reword', message: 'ONE REWORDED\n\nwith a body' }, pick(f.two)] })
    expect(await subjects(f.r, 3)).toEqual(['two', 'ONE REWORDED', 'base'])
    expect(await out(f.r, ['log', '-1', '--format=%B', 'HEAD~1'])).toBe('ONE REWORDED\n\nwith a body')
    expect(await out(f.r, ['log', '-1', '--format=%an <%ae> %at', 'HEAD~1'])).toBe(author)
    expect(await status(f.r)).toBe('')
  })

  it('squashes commits with the given message', async () => {
    const f = await fixture()
    await interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.one), { sha: f.two, action: 'squash', message: 'ONE AND TWO' }, pick(f.three)] })
    expect(await subjects(f.r, 3)).toEqual(['three', 'ONE AND TWO', 'base'])
    expect(await out(f.r, ['log', '-1', '--format=%B', 'HEAD~1'])).toBe('ONE AND TWO')
    expect(await out(f.r, ['ls-tree', '-r', '--name-only', 'HEAD~1'])).toBe('a.txt\nb.txt\nbase.txt\nf.txt')
  })

  it('lets git combine the messages of a squash that has none', async () => {
    const f = await fixture()
    await interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.one), { sha: f.two, action: 'squash' }, pick(f.three)] })
    expect(await subjects(f.r, 2)).toEqual(['three', 'one'])
    expect(await out(f.r, ['log', '-1', '--format=%B', 'HEAD~1'])).toBe('one\n\ntwo')
  })

  it('ends a run of squashes and fixups with the message given for it', async () => {
    const f = await fixture()
    await interactiveRebase(f.r.repo, {
      onto: f.base,
      steps: [pick(f.one), { sha: f.two, action: 'fixup' }, { sha: f.three, action: 'squash', message: 'THE WHOLE GROUP' }, pick(f.four)],
    })
    expect(await subjects(f.r, 3)).toEqual(['four', 'THE WHOLE GROUP', 'base'])
    expect(await out(f.r, ['ls-tree', '-r', '--name-only', 'HEAD~1'])).toBe('a.txt\nb.txt\nbase.txt\nc.txt\nf.txt')
  })

  it('folds a fixup into the commit before it and drops its message', async () => {
    const f = await fixture()
    await interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.one), { sha: f.two, action: 'fixup' }, { sha: f.three, action: 'fixup' }] })
    expect(await subjects(f.r, 2)).toEqual(['one', 'base'])
    expect(await out(f.r, ['ls-tree', '-r', '--name-only', 'HEAD'])).toBe('a.txt\nb.txt\nbase.txt\nc.txt\nf.txt')
  })

  it('drops the commits marked for it', async () => {
    const f = await fixture()
    await interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.one), { sha: f.two, action: 'drop' }, pick(f.three)] })
    expect(await subjects(f.r, 3)).toEqual(['three', 'one', 'base'])
    expect(await f.r.exists('b.txt')).toBe(false)
  })

  it('moves the branch to onto when every step is dropped', async () => {
    const f = await fixture()
    expect(await interactiveRebase(f.r.repo, { onto: f.base, steps: [{ sha: f.one, action: 'drop' }, { sha: f.two, action: 'drop' }] })).toEqual({ status: 'clean', conflicted: [] })
    expect(await head(f.r)).toBe(f.base)
    expect(await out(f.r, ['symbolic-ref', '--short', 'HEAD'])).toBe('main')
    expect(await out(f.r, ['ls-files'])).toBe('base.txt\nf.txt')
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('refuses to drop everything onto a dirty working tree instead of discarding the changes', async () => {
    const f = await fixture()
    await f.r.write('base.txt', 'uncommitted\n')
    const promise = interactiveRebase(f.r.repo, { onto: f.base, steps: [{ sha: f.one, action: 'drop' }, { sha: f.two, action: 'drop' }] })
    await expect(promise).rejects.toBeInstanceOf(GitError)
    await expect(promise).rejects.toThrow(/unstaged changes/)
    expect(await head(f.r)).toBe(f.four)
    expect(await f.r.read('base.txt')).toBe('uncommitted\n')
  })

  it('stashes local changes around the rebase with autostash', async () => {
    const f = await fixture()
    await f.r.write('base.txt', 'uncommitted\n')
    expect(await interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.one)], autostash: true })).toEqual({ status: 'clean', conflicted: [] })
    expect(await subjects(f.r, 2)).toEqual(['one', 'base'])
    expect(await f.r.read('base.txt')).toBe('uncommitted\n')
    expect(await stashList(f.r)).toBe('')
  })

  it('pauses on edit without reporting a conflict, and continues after an amend', async () => {
    const f = await fixture()
    expect(await interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.one), { sha: f.two, action: 'edit' }, pick(f.three)] })).toEqual({
      status: 'clean',
      conflicted: [],
    })
    // `edit` applies the commit and only then pauses.
    expect(await subjects(f.r, 2)).toEqual(['two', 'one'])
    expect(await getOperation(f.r.repo)).toEqual({
      type: 'rebase',
      onto: f.base,
      origHead: f.four,
      branch: 'main',
      step: 2,
      total: 3,
      stoppedSha: f.two,
      stoppedForEdit: true,
      lastAction: `edit ${f.two}`,
      autostash: undefined,
      am: false,
      conflicted: [],
    })

    await f.r.write('extra.txt', 'added while paused\n')
    await f.r.git(['add', 'extra.txt'])
    // git rejects `--no-verify` next to `--continue`, so this must not be passed through.
    expect(await continueOperation(f.r.repo, { noVerify: true })).toEqual({ status: 'clean', conflicted: [] })
    expect(await subjects(f.r, 4)).toEqual(['three', 'two', 'one', 'base'])
    expect(await out(f.r, ['ls-tree', '-r', '--name-only', 'HEAD~1'])).toContain('extra.txt')
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('does not mistake a change made during an edit pause for a conflict, nor a refused continue for success', async () => {
    const f = await fixture()
    await interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.one), { sha: f.two, action: 'edit' }, pick(f.three)] })
    await f.r.write('base.txt', 'edited while paused\n')
    expect(await status(f.r)).toBe(' M base.txt')
    expect(await getOperation(f.r.repo)).toMatchObject({ type: 'rebase', stoppedForEdit: true, conflicted: [] })

    // git refuses to continue over an unstaged change and leaves the rebase paused. That is a failure to
    // continue, not the pause itself, so it must not be reported as clean.
    await expect(continueOperation(f.r.repo)).rejects.toBeInstanceOf(GitError)
    expect(await getOperation(f.r.repo)).toMatchObject({ type: 'rebase', stoppedForEdit: true, step: 2 })
    expect(await subjects(f.r, 3)).toEqual(['two', 'one', 'base'])

    // Staged, the change is amended into the commit being edited and the rebase goes on.
    await f.r.git(['add', 'base.txt'])
    expect(await continueOperation(f.r.repo)).toEqual({ status: 'clean', conflicted: [] })
    expect(await subjects(f.r, 4)).toEqual(['three', 'two', 'one', 'base'])
    expect(await f.r.read('base.txt')).toBe('edited while paused\n')
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('stops on a conflict and reports it; continuing after resolving finishes the rebase', async () => {
    const f = await fixture()
    expect(await interactiveRebase(f.r.repo, { onto: f.onto, steps: [pick(f.one), pick(f.two)] })).toEqual({ status: 'conflicts', conflicted: ['f.txt'] })
    expect(await status(f.r)).toContain('UU f.txt')
    expect(await getOperation(f.r.repo)).toEqual({
      type: 'rebase',
      onto: f.onto,
      origHead: f.four,
      branch: 'main',
      step: 1,
      total: 2,
      stoppedSha: f.one,
      stoppedForEdit: false,
      lastAction: `pick ${f.one}`,
      autostash: undefined,
      am: false,
      conflicted: ['f.txt'],
    })
    // HEAD is detached while the rebase is stopped.
    expect(await out(f.r, ['rev-parse', 'HEAD'])).toBe(f.onto)

    expect(await continueOperation(f.r.repo)).toEqual({ status: 'conflicts', conflicted: ['f.txt'] })
    expect(await f.r.exists('.git/rebase-merge')).toBe(true)

    await f.r.write('f.txt', 'resolved\nline2\n')
    await f.r.git(['add', 'f.txt'])
    expect(await continueOperation(f.r.repo)).toEqual({ status: 'clean', conflicted: [] })
    expect(await subjects(f.r, 3)).toEqual(['two', 'one', 'ontowork'])
    expect(await f.r.read('f.txt')).toBe('resolved\nline2\n')
    expect(await out(f.r, ['symbolic-ref', '--short', 'HEAD'])).toBe('main')
    expect(await out(f.r, ['rev-parse', 'main'])).toBe(await head(f.r))
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('aborts a rebase stopped on a conflict and puts everything back', async () => {
    const f = await fixture()
    await interactiveRebase(f.r.repo, { onto: f.onto, steps: [pick(f.one), pick(f.two)] })
    await abortOperation(f.r.repo)
    expect(await head(f.r)).toBe(f.four)
    expect(await out(f.r, ['symbolic-ref', '--short', 'HEAD'])).toBe('main')
    expect(await status(f.r)).toBe('')
    expect(await f.r.read('f.txt')).toBe('one\nline2\nline3\n')
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('reports the stashed local changes while a rebase with autostash is stopped', async () => {
    const f = await fixture()
    await f.r.write('base.txt', 'uncommitted\n')
    expect(await interactiveRebase(f.r.repo, { onto: f.onto, steps: [pick(f.one)], autostash: true })).toEqual({ status: 'conflicts', conflicted: ['f.txt'] })
    // The change is parked in a stash commit, not left in the working tree and not in the stash list.
    expect(await f.r.read('base.txt')).toBe('base\n')
    expect(await stashList(f.r)).toBe('')
    const operation = await getOperation(f.r.repo)
    expect(operation).toMatchObject({ type: 'rebase', conflicted: ['f.txt'] })
    const autostash = operation?.type === 'rebase' ? operation.autostash : undefined
    expect(autostash).toMatch(/^[0-9a-f]{40}$/)
    expect(await out(f.r, ['show', '-s', '--format=%s', autostash!])).toMatch(/autostash$/)

    await f.r.write('f.txt', 'resolved\nline2\nline3\n')
    await f.r.git(['add', 'f.txt'])
    expect(await continueOperation(f.r.repo)).toEqual({ status: 'clean', conflicted: [] })
    // Finishing the rebase applies the stash again.
    expect(await f.r.read('base.txt')).toBe('uncommitted\n')
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('skips the commit that conflicts and replays the rest', async () => {
    const f = await fixture()
    await interactiveRebase(f.r.repo, { onto: f.onto, steps: [pick(f.one), pick(f.two)] })
    await skipCommit(f.r.repo)
    expect(await subjects(f.r, 2)).toEqual(['two', 'ontowork'])
    expect(await f.r.exists('a.txt')).toBe(false)
    expect(await f.r.exists('b.txt')).toBe(true)
    expect(await out(f.r, ['symbolic-ref', '--short', 'HEAD'])).toBe('main')
  })

  it('counts only the commits as steps, not the commands it adds for rewording', async () => {
    const f = await fixture()
    await interactiveRebase(f.r.repo, { onto: f.onto, steps: [{ sha: f.three, action: 'reword', message: 'THREE REWORDED' }, pick(f.one), pick(f.two)] })
    expect(await getOperation(f.r.repo)).toMatchObject({ type: 'rebase', step: 2, total: 3, stoppedSha: f.one })
    expect(await out(f.r, ['log', '-1', '--format=%s'])).toBe('THREE REWORDED')
    await f.r.git(['rebase', '--abort'])
    expect(await head(f.r)).toBe(f.four)
  })

  it('rejects a squash or fixup that has no commit to fold into, before running anything', async () => {
    const f = await fixture()
    for (const action of ['squash', 'fixup'] as const) {
      for (const steps of [[{ sha: f.one, action }, pick(f.two)], [{ sha: f.one, action: 'drop' as const }, { sha: f.two, action }, pick(f.three)]]) {
        const promise = interactiveRebase(f.r.repo, { onto: f.base, steps })
        await expect(promise).rejects.toThrow(new RegExp(`Cannot ${action}`))
        await expect(promise).rejects.not.toBeInstanceOf(GitError)
      }
    }
    expect(await head(f.r)).toBe(f.four)
    expect(await f.r.exists('.git/rebase-merge')).toBe(false)
  })

  it('rejects a squash or fixup right after an edit, before running anything', async () => {
    const f = await fixture()
    const promise = interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.one), { sha: f.two, action: 'edit' }, { sha: f.three, action: 'squash' }] })
    await expect(promise).rejects.toThrow(/Cannot squash/)
    expect(await head(f.r)).toBe(f.four)
    expect(await f.r.exists('.git/rebase-merge')).toBe(false)
  })

  it('rejects a merge commit before running anything', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    await f.r.git(['merge', '-q', '--no-ff', '-m', 'merge main', 'main'])
    const mergeCommit = await head(f.r)
    await f.r.git(['checkout', '-q', 'main'])
    const promise = interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(mergeCommit)] })
    await expect(promise).rejects.toThrow(/merge commit/)
    await expect(promise).rejects.not.toBeInstanceOf(GitError)
    expect(await head(f.r)).toBe(f.four)
    expect(await f.r.exists('.git/rebase-merge')).toBe(false)
  })

  it('rejects a commit that does not exist before running anything', async () => {
    const f = await fixture()
    await expect(interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.one), pick('1234567890123456789012345678901234567890')] })).rejects.toBeInstanceOf(GitError)
    expect(await head(f.r)).toBe(f.four)
    expect(await f.r.exists('.git/rebase-merge')).toBe(false)
  })

  it('propagates git\'s refusal to rebase a dirty working tree', async () => {
    const f = await fixture()
    await f.r.write('base.txt', 'uncommitted\n')
    const promise = interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.one)] })
    await expect(promise).rejects.toBeInstanceOf(GitError)
    await expect(promise).rejects.toThrow(/unstaged changes/)
    expect(await head(f.r)).toBe(f.four)
    expect(await f.r.read('base.txt')).toBe('uncommitted\n')
    expect(await f.r.exists('.git/rebase-merge')).toBe(false)
  })

  it('accepts abbreviated shas and a repeated commit', async () => {
    const f = await fixture()
    await interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.two.slice(0, 7)), pick(f.one), pick(f.one)] })
    // The second pick of the same commit changes nothing and is dropped.
    expect(await subjects(f.r, 3)).toEqual(['one', 'two', 'base'])
    expect(await f.r.exists('b.txt')).toBe(true)
  })

  it('removes the todo and message files it wrote', async () => {
    const f = await fixture()
    const leftovers = async (): Promise<number> => (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith('opengit-rebase-')).length
    const before = await leftovers()
    await interactiveRebase(f.r.repo, { onto: f.base, steps: [pick(f.one), { sha: f.two, action: 'reword', message: 'x' }] })
    expect(await leftovers()).toBe(before)
    await expect(interactiveRebase(f.r.repo, { onto: f.onto, steps: [pick(f.one), { sha: f.two, action: 'reword', message: 'x' }] })).resolves.toMatchObject({ status: 'conflicts' })
    expect(await leftovers()).toBe(before)
  })
})

describe('cherryPick', () => {
  it('applies a commit and keeps its message, author and date', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    const original = await out(f.r, ['log', '-1', '--format=%an <%ae> %at', f.two])
    expect(await cherryPick(f.r.repo, [f.two])).toEqual({ status: 'clean', conflicted: [] })
    expect(await subjects(f.r, 2)).toEqual(['two', 'ontowork'])
    expect(await out(f.r, ['log', '-1', '--format=%an <%ae> %at'])).toBe(original)
    expect(await f.r.read('b.txt')).toBe('b\n')
    expect(await status(f.r)).toBe('')
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('applies several commits in order', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    expect(await cherryPick(f.r.repo, [f.two, f.three])).toEqual({ status: 'clean', conflicted: [] })
    expect(await subjects(f.r, 3)).toEqual(['three', 'two', 'ontowork'])
  })

  it('stops on a conflict, and aborting restores the branch', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    expect(await cherryPick(f.r.repo, [f.one])).toEqual({ status: 'conflicts', conflicted: ['f.txt'] })
    expect(await status(f.r)).toContain('UU f.txt')
    expect(await out(f.r, ['rev-parse', 'CHERRY_PICK_HEAD'])).toBe(f.one)
    expect(await head(f.r)).toBe(f.onto)
    await abortOperation(f.r.repo)
    expect(await status(f.r)).toBe('')
    expect(await f.r.read('f.txt')).toBe('ONTO\nline2\nline3\n')
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('lists only the conflicted paths, not other local changes', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await f.r.write('base.txt', 'uncommitted\n')
    expect(await cherryPick(f.r.repo, [f.one])).toEqual({ status: 'conflicts', conflicted: ['f.txt'] })
    expect(await unmerged(f.r.repo)).toEqual(['f.txt'])
    expect(await status(f.r)).toBe('A  a.txt\n M base.txt\nUU f.txt')
  })

  it('continues after the conflicts are resolved', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await cherryPick(f.r.repo, [f.one])
    await f.r.write('f.txt', 'picked\nline2\n')
    await f.r.git(['add', 'f.txt'])
    expect(await continueOperation(f.r.repo)).toEqual({ status: 'clean', conflicted: [] })
    expect(await subjects(f.r, 2)).toEqual(['one', 'ontowork'])
    expect(await f.r.read('a.txt')).toBe('a\n')
  })

  it('keeps going after a conflict in the middle of several picks', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    expect(await cherryPick(f.r.repo, [f.two, f.one, f.three])).toEqual({ status: 'conflicts', conflicted: ['f.txt'] })
    expect(await subjects(f.r, 2)).toEqual(['two', 'ontowork'])
    expect(await getOperation(f.r.repo)).toEqual({ type: 'cherry-pick', heads: [f.one], origHead: f.onto, conflicted: ['f.txt'] })
    await f.r.write('f.txt', 'picked\nline2\n')
    await f.r.git(['add', 'f.txt'])
    expect(await continueOperation(f.r.repo)).toEqual({ status: 'clean', conflicted: [] })
    expect(await subjects(f.r, 4)).toEqual(['three', 'one', 'two', 'ontowork'])
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('skips a pick that conflicts', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await cherryPick(f.r.repo, [f.one, f.two])
    await skipCommit(f.r.repo)
    expect(await subjects(f.r, 2)).toEqual(['two', 'ontowork'])
    expect(await f.r.exists('a.txt')).toBe(false)
    expect(await f.r.exists('b.txt')).toBe(true)
  })

  it('aborts a multi-pick on a conflict and discards the picks that applied', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await cherryPick(f.r.repo, [f.two, f.one])
    await abortOperation(f.r.repo)
    expect(await head(f.r)).toBe(f.onto)
    expect(await f.r.exists('b.txt')).toBe(false)
    expect(await status(f.r)).toBe('')
  })

  it('reports a pick whose change is already present as empty, and leaves no state behind', async () => {
    const f = await fixture()
    expect(await cherryPick(f.r.repo, [f.two])).toEqual({ status: 'noop', detail: 'empty', conflicted: [] })
    expect(await head(f.r)).toBe(f.four)
    expect(await f.r.exists('.git/CHERRY_PICK_HEAD')).toBe(false)
    expect(await f.r.exists('.git/sequencer')).toBe(false)
    expect(await getOperation(f.r.repo)).toBeNull()
    // A stale sequence would make the next pick fail with "already in progress".
    await f.r.git(['checkout', '-q', 'onto'])
    expect(await cherryPick(f.r.repo, [f.two])).toEqual({ status: 'clean', conflicted: [] })
  })

  it('keeps the commits before a later pick that turns out to be empty, and ends the sequence', async () => {
    const f = await fixture()
    // Listing the same commit twice is not enough: git drops repeats from a sequence.
    await f.r.git(['checkout', '-q', '-b', 'copy', f.base])
    await f.r.write('c.txt', 'c\n')
    const copy = await f.r.commit('a copy of three')
    await f.r.git(['checkout', '-q', 'onto'])
    // `three` was applied, so this is no no-op: only `copy` had nothing left to add.
    expect(await cherryPick(f.r.repo, [f.three, copy])).toEqual({ status: 'clean', detail: 'empty', conflicted: [] })
    expect(await subjects(f.r, 2)).toEqual(['three', 'ontowork'])
    expect(await f.r.exists('.git/sequencer')).toBe(false)
    expect(await f.r.exists('.git/CHERRY_PICK_HEAD')).toBe(false)
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('goes on with the rest of the sequence when an earlier pick turns out to be empty', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', '-b', 'fresh', f.base])
    await f.r.write('c.txt', 'c\n')
    await f.r.commit('a copy of three')
    expect(await cherryPick(f.r.repo, [f.three, f.two])).toEqual({ status: 'clean', detail: 'empty', conflicted: [] })
    // `three` changed nothing because the copy already had; `two` after it was still applied.
    expect(await subjects(f.r, 2)).toEqual(['two', 'a copy of three'])
    expect(await f.r.exists('b.txt')).toBe(true)
    expect(await f.r.exists('.git/sequencer')).toBe(false)
    expect(await f.r.exists('.git/CHERRY_PICK_HEAD')).toBe(false)
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('reports a no-op when every pick left in the sequence is empty', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', '-b', 'fresh', f.base])
    await f.r.write('b.txt', 'b\n')
    await f.r.write('c.txt', 'c\n')
    await f.r.commit('copies of two and three')
    expect(await cherryPick(f.r.repo, [f.three, f.two])).toEqual({ status: 'noop', detail: 'empty', conflicted: [] })
    expect(await subjects(f.r, 1)).toEqual(['copies of two and three'])
    expect(await f.r.exists('.git/sequencer')).toBe(false)
  })

  it('stops on a conflict after skipping an empty pick', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await f.r.write('s.txt', 's\n')
    const present = await f.r.commit('a file that is already here')
    // Picking the tip changes nothing; `one` after it conflicts with `onto`.
    expect(await cherryPick(f.r.repo, [present, f.one])).toEqual({ status: 'conflicts', conflicted: ['f.txt'] })
    expect(await out(f.r, ['rev-parse', 'CHERRY_PICK_HEAD'])).toBe(f.one)
    expect(await head(f.r)).toBe(present)
    await abortOperation(f.r.repo)
    expect(await head(f.r)).toBe(present)
  })

  it('leaves the changes staged with noCommit', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    expect(await cherryPick(f.r.repo, [f.two], { noCommit: true })).toEqual({ status: 'clean', conflicted: [] })
    expect(await head(f.r)).toBe(f.onto)
    expect(await out(f.r, ['diff', '--cached', '--name-only'])).toBe('b.txt')
    expect(await status(f.r)).toBe('A  b.txt')
  })

  it('picks the changes of a merge commit relative to the given parent', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    await f.r.git(['merge', '-q', '--no-ff', '-m', 'merge main', 'main'])
    const mergeCommit = await head(f.r)
    await f.r.git(['checkout', '-q', '-b', 'fresh', f.base])
    expect(await cherryPick(f.r.repo, [mergeCommit], { mainline: 1 })).toEqual({ status: 'clean', conflicted: [] })
    // The changes relative to the first parent are main's; s.txt is in both of the merge's parents, so it is not among them.
    expect(await out(f.r, ['ls-tree', '-r', '--name-only', 'HEAD'])).toBe('a.txt\nb.txt\nbase.txt\nc.txt\nd.txt\nf.txt')
  })

  it('rejects a merge commit without a mainline, and an unknown commit', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    await f.r.git(['merge', '-q', '--no-ff', '-m', 'merge main', 'main'])
    const mergeCommit = await head(f.r)
    await f.r.git(['checkout', '-q', 'main'])
    await expect(cherryPick(f.r.repo, [mergeCommit])).rejects.toThrow(/is a merge but no -m option was given/)
    await expect(cherryPick(f.r.repo, ['1234567890123456789012345678901234567890'])).rejects.toThrow(/bad object/)
    expect(await head(f.r)).toBe(f.four)
    expect(await f.r.exists('.git/CHERRY_PICK_HEAD')).toBe(false)
  })

  it('propagates git\'s refusal when local changes would be overwritten', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await f.r.write('f.txt', 'dirty\nline2\n')
    await expect(cherryPick(f.r.repo, [f.one])).rejects.toThrow(/would be overwritten by merge/)
    expect(await f.r.read('f.txt')).toBe('dirty\nline2\n')
    expect(await f.r.exists('.git/CHERRY_PICK_HEAD')).toBe(false)
  })

  it('accepts noVerify', async () => {
    const f = await fixture()
    expect(await cherryPick(f.r.repo, [f.two], { noVerify: true })).toEqual({ status: 'noop', detail: 'empty', conflicted: [] })
  })
})

describe('revert', () => {
  it('creates a commit that undoes the changes', async () => {
    const f = await fixture()
    expect(await revert(f.r.repo, [f.three])).toEqual({ status: 'clean', conflicted: [] })
    expect(await out(f.r, ['log', '-1', '--format=%s'])).toBe('Revert "three"')
    expect(await out(f.r, ['log', '-1', '--format=%B'])).toContain(`This reverts commit ${f.three}`)
    expect(await out(f.r, ['log', '-1', '--format=%an'])).toBe('Ada Author')
    expect(await f.r.exists('c.txt')).toBe(false)
    expect(await status(f.r)).toBe('')
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('opens no editor when noEdit is false either', async () => {
    const f = await fixture()
    expect(await revert(f.r.repo, [f.three], { noEdit: false })).toEqual({ status: 'clean', conflicted: [] })
    expect(await out(f.r, ['log', '-1', '--format=%s'])).toBe('Revert "three"')
  })

  it('stops on a conflict, and aborting restores the working tree', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    expect(await revert(f.r.repo, [f.one])).toEqual({ status: 'conflicts', conflicted: ['f.txt'] })
    expect(await status(f.r)).toContain('UU f.txt')
    expect(await out(f.r, ['rev-parse', 'REVERT_HEAD'])).toBe(f.one)
    expect(await head(f.r)).toBe(f.onto)
    await abortOperation(f.r.repo)
    expect(await f.r.read('f.txt')).toBe('ONTO\nline2\nline3\n')
    expect(await status(f.r)).toBe('')
  })

  it('continues after the conflicts are resolved', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await revert(f.r.repo, [f.one])
    await f.r.write('f.txt', 'reverted\nline2\n')
    await f.r.git(['add', 'f.txt'])
    expect(await continueOperation(f.r.repo)).toEqual({ status: 'clean', conflicted: [] })
    expect(await out(f.r, ['log', '-1', '--format=%s'])).toBe('Revert "one"')
    expect(await f.r.exists('a.txt')).toBe(false)
  })

  it('skips a revert that conflicts and goes on with the rest', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await cherryPick(f.r.repo, [f.two, f.three])
    await revert(f.r.repo, [f.one, f.two, f.three])
    await skipCommit(f.r.repo)
    expect(await subjects(f.r, 3)).toEqual(['Revert "three"', 'Revert "two"', 'three'])
    expect(await f.r.read('f.txt')).toBe('ONTO\nline2\nline3\n')
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('reports a revert with nothing left to undo as empty, and leaves no state behind', async () => {
    const f = await fixture()
    await f.r.remove('b.txt')
    await f.r.commit('remove b')
    expect(await revert(f.r.repo, [f.two])).toEqual({ status: 'noop', detail: 'empty', conflicted: [] })
    expect(await subjects(f.r, 1)).toEqual(['remove b'])
    expect(await f.r.exists('.git/REVERT_HEAD')).toBe(false)
    expect(await f.r.exists('.git/sequencer')).toBe(false)
    // A stale sequence would make the next revert fail with "already in progress".
    expect(await revert(f.r.repo, [f.three])).toEqual({ status: 'clean', conflicted: [] })
  })

  it('keeps the revert before a later one that turns out to be empty, and ends the sequence', async () => {
    const f = await fixture()
    await f.r.remove('b.txt')
    await f.r.commit('remove b')
    expect(await revert(f.r.repo, [f.three, f.two])).toEqual({ status: 'clean', detail: 'empty', conflicted: [] })
    expect(await subjects(f.r, 2)).toEqual(['Revert "three"', 'remove b'])
    expect(await f.r.exists('.git/sequencer')).toBe(false)
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('goes on with the rest of the sequence when an earlier revert turns out to be empty', async () => {
    const f = await fixture()
    await f.r.remove('b.txt')
    await f.r.commit('remove b')
    // Nothing was left to undo in `two`, so only `three` is reverted.
    expect(await revert(f.r.repo, [f.two, f.three])).toEqual({ status: 'clean', detail: 'empty', conflicted: [] })
    expect(await subjects(f.r, 2)).toEqual(['Revert "three"', 'remove b'])
    expect(await f.r.exists('c.txt')).toBe(false)
    expect(await f.r.exists('.git/sequencer')).toBe(false)
  })

  it('propagates git\'s refusal when local changes would be overwritten', async () => {
    const f = await fixture()
    await f.r.write('f.txt', 'line1\nline2\ndirty\n')
    await expect(revert(f.r.repo, [f.one])).rejects.toThrow(/would be overwritten by merge/)
    expect(await f.r.read('f.txt')).toBe('line1\nline2\ndirty\n')
    expect(await f.r.exists('.git/REVERT_HEAD')).toBe(false)
  })

  it('leaves the changes staged with noCommit', async () => {
    const f = await fixture()
    expect(await revert(f.r.repo, [f.three], { noCommit: true })).toEqual({ status: 'clean', conflicted: [] })
    expect(await head(f.r)).toBe(f.four)
    expect(await out(f.r, ['diff', '--cached', '--name-status'])).toBe('D\tc.txt')
  })

  it('reverts a merge commit relative to the given mainline, which keeps that parent\'s side', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    await f.r.git(['merge', '-q', '--no-ff', '-m', 'merge main', 'main'])
    const mergeCommit = await head(f.r)
    // With the first parent as the mainline, everything the merge brought in from the other side is undone.
    expect(await revert(f.r.repo, [mergeCommit], { mainline: 1 })).toEqual({ status: 'clean', conflicted: [] })
    expect(await out(f.r, ['ls-tree', '-r', '--name-only', 'HEAD'])).toBe('base.txt\nf.txt\ns.txt')
    // With the second, it is the first side's changes that are undone.
    await f.r.git(['reset', '-q', '--hard', mergeCommit])
    expect(await revert(f.r.repo, [mergeCommit], { mainline: 2 })).toEqual({ status: 'clean', conflicted: [] })
    expect(await out(f.r, ['ls-tree', '-r', '--name-only', 'HEAD'])).toBe('a.txt\nb.txt\nbase.txt\nc.txt\nd.txt\nf.txt')
  })

  it('rejects a merge commit without a mainline', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'side'])
    await f.r.git(['merge', '-q', '--no-ff', '-m', 'merge main', 'main'])
    const mergeCommit = await head(f.r)
    await f.r.git(['checkout', '-q', 'main'])
    await expect(revert(f.r.repo, [mergeCommit])).rejects.toThrow(/is a merge but no -m option was given/)
    expect(await head(f.r)).toBe(f.four)
  })
})

describe('reset', () => {
  it('moves the branch and keeps the changes staged with soft', async () => {
    const f = await fixture()
    await reset(f.r.repo, f.three, 'soft')
    expect(await head(f.r)).toBe(f.three)
    expect(await status(f.r)).toBe('A  d.txt')
    expect(await f.r.read('d.txt')).toBe('d\n')
  })

  it('moves the branch and unstages the changes with mixed', async () => {
    const f = await fixture()
    await reset(f.r.repo, f.three, 'mixed')
    expect(await head(f.r)).toBe(f.three)
    expect(await status(f.r)).toBe('?? d.txt')
    expect(await f.r.read('d.txt')).toBe('d\n')
  })

  it('moves the branch and discards the changes with hard', async () => {
    const f = await fixture()
    await f.r.write('base.txt', 'uncommitted\n')
    await reset(f.r.repo, f.three, 'hard')
    expect(await head(f.r)).toBe(f.three)
    expect(await status(f.r)).toBe('')
    expect(await f.r.exists('d.txt')).toBe(false)
    expect(await f.r.read('base.txt')).toBe('base\n')
  })

  it('keeps local changes to files the reset does not touch with keep and merge', async () => {
    const f = await fixture()
    await f.r.write('base.txt', 'uncommitted\n')
    await reset(f.r.repo, f.three, 'keep')
    expect(await head(f.r)).toBe(f.three)
    expect(await f.r.read('base.txt')).toBe('uncommitted\n')
    expect(await status(f.r)).toBe(' M base.txt')

    await reset(f.r.repo, f.four, 'hard')
    await f.r.write('base.txt', 'uncommitted\n')
    await reset(f.r.repo, f.three, 'merge')
    expect(await head(f.r)).toBe(f.three)
    expect(await f.r.read('base.txt')).toBe('uncommitted\n')
  })

  it('accepts any revision as the target and rejects an unknown one', async () => {
    const f = await fixture()
    await reset(f.r.repo, 'main~2', 'hard')
    expect(await head(f.r)).toBe(f.two)
    await expect(reset(f.r.repo, 'nosuchref', 'hard')).rejects.toThrow(/nosuchref/)
    expect(await head(f.r)).toBe(f.two)
  })
})

describe('getOperation', () => {
  it('returns null when nothing is in progress', async () => {
    const f = await fixture()
    expect(await getOperation(f.r.repo)).toBeNull()
    // Files git leaves behind after a clean operation do not mean one is in progress.
    await f.r.git(['merge', '--no-ff', '-q', '-m', 'merge feature', 'feature'])
    await f.r.git(['reset', '-q', '--hard', 'HEAD~1'])
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('describes a conflicted merge', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await merge(f.r.repo, { ref: 'main', message: 'Custom message\n\nbody' })
    expect(await getOperation(f.r.repo)).toEqual({ type: 'merge', heads: [f.four], origHead: f.onto, message: 'Custom message', conflicted: ['f.txt'] })
  })

  it('reads the state files of its own worktree', async () => {
    const f = await fixture()
    const dir = await scratchDir(f.r, 'worktree')
    await f.r.git(['worktree', 'add', '-q', dir, 'onto'])
    const worktree = await f.r.open(dir)
    expect(await cherryPick(worktree, [f.one])).toEqual({ status: 'conflicts', conflicted: ['f.txt'] })
    expect(await getOperation(worktree)).toEqual({ type: 'cherry-pick', heads: [f.one], origHead: f.onto, conflicted: ['f.txt'] })
    expect(await getOperation(f.r.repo)).toBeNull()
    await abortOperation(worktree)
    expect(await getOperation(worktree)).toBeNull()
  })

  it('describes a rebase stopped on a conflict that the legacy apply backend runs', async () => {
    const f = await fixture()
    await f.r.git(['-c', 'rebase.backend=apply', 'rebase', 'onto']).catch(() => '')
    expect(await f.r.exists('.git/rebase-apply')).toBe(true)
    expect(await getOperation(f.r.repo)).toEqual({
      type: 'rebase',
      onto: f.onto,
      origHead: f.four,
      branch: 'main',
      step: 1,
      total: 4,
      stoppedSha: f.one,
      stoppedForEdit: false,
      lastAction: undefined,
      autostash: undefined,
      am: true,
      conflicted: ['f.txt'],
    })
    await f.r.write('f.txt', 'resolved\nline2\n')
    await f.r.git(['add', 'f.txt'])
    expect(await continueOperation(f.r.repo)).toEqual({ status: 'clean', conflicted: [] })
    expect(await subjects(f.r, 5)).toEqual(['four', 'three', 'two', 'one', 'ontowork'])
  })

  it('describes and aborts a plain git am, which shares the apply backend\'s directory', async () => {
    const f = await fixture()
    await f.r.mkdir('patches')
    await f.r.git(['format-patch', '-q', '-o', 'patches', `${f.base}..main`])
    const patches = (await fs.readdir(path.join(f.r.dir, 'patches'))).map((name) => path.join('patches', name))
    await f.r.git(['checkout', '-q', '-B', 'main', f.base])
    await f.r.write('f.txt', 'CONFLICT\nline2\n')
    const conflicting = await f.r.commit('conflicting')
    await f.r.git(['am', ...patches]).catch(() => '')

    expect(await getOperation(f.r.repo)).toEqual({
      type: 'rebase',
      onto: conflicting,
      origHead: conflicting,
      branch: undefined,
      step: 1,
      total: 4,
      stoppedSha: undefined,
      stoppedForEdit: false,
      lastAction: undefined,
      autostash: undefined,
      am: true,
      conflicted: [],
    })
    // `git rebase --abort` refuses an am session.
    await abortOperation(f.r.repo)
    expect(await f.r.exists('.git/rebase-apply')).toBe(false)
    expect(await head(f.r)).toBe(conflicting)
    expect(await getOperation(f.r.repo)).toBeNull()
  })

  it('skips and continues a plain git am', async () => {
    const f = await fixture()
    await f.r.mkdir('patches')
    await f.r.git(['format-patch', '-q', '-o', 'patches', `${f.base}..main`])
    const patches = (await fs.readdir(path.join(f.r.dir, 'patches'))).map((name) => path.join('patches', name))
    await f.r.git(['checkout', '-q', '-B', 'main', f.base])
    await f.r.write('f.txt', 'CONFLICT\nline2\n')
    const conflicting = await f.r.commit('conflicting')
    await f.r.git(['am', ...patches]).catch(() => '')
    await skipCommit(f.r.repo)
    expect(await subjects(f.r, 5)).toEqual(['four', 'three', 'two', 'conflicting', 'base'])
    expect(await getOperation(f.r.repo)).toBeNull()

    await f.r.git(['reset', '-q', '--hard', conflicting])
    await f.r.git(['am', '-3', ...patches]).catch(() => '')
    expect(await getOperation(f.r.repo)).toMatchObject({ type: 'rebase', am: true, conflicted: ['f.txt'] })
    expect(await continueOperation(f.r.repo)).toEqual({ status: 'conflicts', conflicted: ['f.txt'] })
    await f.r.write('f.txt', 'one\nline2\n')
    await f.r.git(['add', 'f.txt'])
    expect(await continueOperation(f.r.repo)).toEqual({ status: 'clean', conflicted: [] })
    expect(await subjects(f.r, 5)).toEqual(['four', 'three', 'two', 'one', 'conflicting'])
  })
})

describe('continueOperation and skipCommit', () => {
  it('refuse to continue while conflicts are unresolved, without running anything', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await cherryPick(f.r.repo, [f.one])
    const before = await out(f.r, ['ls-files', '-u'])
    const commands: string[][] = []
    const run = f.r.repo.run.bind(f.r.repo)
    vi.spyOn(f.r.repo, 'run').mockImplementation((args, options) => {
      commands.push(args)
      return run(args, options)
    })
    expect(await continueOperation(f.r.repo)).toEqual({ status: 'conflicts', conflicted: ['f.txt'] })
    // git would refuse too, but no command besides reading the conflicts was even started.
    expect(commands.filter((args) => args[0] !== 'diff')).toEqual([])
    expect(await out(f.r, ['ls-files', '-u'])).toBe(before)
    expect(await getOperation(f.r.repo)).toMatchObject({ type: 'cherry-pick' })
  })

  it('reject when there is nothing to continue or skip', async () => {
    const f = await fixture()
    await expect(continueOperation(f.r.repo)).rejects.toBeInstanceOf(GitError)
    await expect(continueOperation(f.r.repo)).rejects.toThrow(/Nothing to continue/)
    await expect(skipCommit(f.r.repo)).rejects.toThrow(/Nothing to skip/)
    expect(await head(f.r)).toBe(f.four)
  })

  it('reject for a merge, which is concluded by committing', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await merge(f.r.repo, { ref: 'main', strategyOption: 'ours', noCommit: true })
    expect(await getOperation(f.r.repo)).toMatchObject({ type: 'merge' })
    await expect(continueOperation(f.r.repo)).rejects.toThrow(/A merge is not continued/)
    await expect(skipCommit(f.r.repo)).rejects.toThrow(/A merge has no commit to skip/)
    expect(await getOperation(f.r.repo)).toMatchObject({ type: 'merge' })
  })

  it('abort a conflicted merge and put the branch back', async () => {
    const f = await fixture()
    await f.r.git(['checkout', '-q', 'onto'])
    await merge(f.r.repo, { ref: 'main' })
    await abortOperation(f.r.repo)
    expect(await head(f.r)).toBe(f.onto)
    expect(await status(f.r)).toBe('')
    expect(await f.r.read('f.txt')).toBe('ONTO\nline2\nline3\n')
    expect(await f.r.exists('d.txt')).toBe(false)
  })

  it('abort does nothing when no operation is in progress', async () => {
    const f = await fixture()
    expect(await abortOperation(f.r.repo)).toBeUndefined()
    expect(await head(f.r)).toBe(f.four)
  })
})
