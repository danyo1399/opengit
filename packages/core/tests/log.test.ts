import { promises as fs } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { compareBranches, formatPatch, getCommit, getLog, isAncestor, listRevRange, mergeBase, revParse, searchCommits } from '../src/git/log'
import { GitError, openRepo, Repo } from '../src/git/repo'
import { createRepoTemplate, createTempRepo, type RepoTemplate, type TestRepo } from './helpers'

/** `git commit` with a message that has to be kept verbatim. */
async function commitVerbatim(t: TestRepo, message: string): Promise<string> {
  await t.git(['add', '-A'])
  await t.repo.run(['commit', '-q', '--allow-empty', '--cleanup=verbatim', '-F', '-'], { input: message })
  return (await t.git(['rev-parse', 'HEAD'])).trim()
}

/**
 * A merge history whose timestamps run opposite to its topology: the root `a`
 * is the newest commit and the merge `m` the oldest, and `c` is older than
 * its parent.
 *
 *   m (oldest)
 *   |\
 *   b c
 *    \|
 *     a (newest)
 */
let skewedShared: { t: TestRepo; a: string; b: string; c: string; m: string } | null = null
let searchableShared: { t: TestRepo; alpha: string; beta: string; brackets: string } | null = null

beforeAll(async () => {
  const skewedRepo = await createTempRepo({ autoCleanup: false })
  await skewedRepo.write('a.txt', 'a\n')
  const a = await skewedRepo.commit('a', '2024-01-05 10:00:00 +0000')
  await skewedRepo.git(['checkout', '-q', '-b', 'feature'])
  await skewedRepo.write('c.txt', 'c\n')
  const c = await skewedRepo.commit('c', '2024-01-02 10:00:00 +0000')
  await skewedRepo.git(['checkout', '-q', 'main'])
  await skewedRepo.write('b.txt', 'b\n')
  const b = await skewedRepo.commit('b', '2024-01-03 10:00:00 +0000')
  const tree = (await skewedRepo.git(['rev-parse', 'main^{tree}'])).trim()
  const date = '2024-01-01 10:00:00 +0000'
  const m = (await skewedRepo.repo.run(['commit-tree', tree, '-p', b, '-p', c, '-m', 'm'], { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })).stdout.trim()
  await skewedRepo.git(['update-ref', 'refs/heads/main', m])
  skewedShared = { t: skewedRepo, a, b, c, m }

  const searchRepo = await createTempRepo({ autoCleanup: false })
  await searchRepo.write('a.txt', 'a\n')
  const alpha = await searchRepo.commit('Add alpha module', '2024-01-01 10:00:00 +0000')
  await searchRepo.write('b.txt', 'b\n')
  await searchRepo.git(['add', '-A'])
  const betaDate = '2025-01-01 10:00:00 +0000'
  await searchRepo.repo.run(
    ['commit', '-q', '--author=Bob Builder <bob@example.com>', '-m', 'Add beta FEATURE'],
    { env: { GIT_AUTHOR_DATE: betaDate, GIT_COMMITTER_DATE: betaDate } },
  )
  const beta = (await searchRepo.git(['rev-parse', 'HEAD'])).trim()
  await searchRepo.git(['checkout', '-q', '-b', 'topic'])
  await searchRepo.write('c.txt', 'c\n')
  const brackets = await searchRepo.commit('Fix [wiki] links (again)', '2024-06-01 10:00:00 +0000')
  await searchRepo.git(['tag', '-a', 'v1', '-m', 'release'])
  searchableShared = { t: searchRepo, alpha, beta, brackets }
})

afterAll(async () => {
  await Promise.all([skewedShared?.t.cleanup(), searchableShared?.t.cleanup()])
  skewedShared = null
  searchableShared = null
})

async function skewedHistory() {
  return skewedShared!
}

describe('getLog', () => {
  it('returns nothing for an unborn branch', async () => {
    const t = await createTempRepo()
    expect(await getLog(t.repo)).toEqual([])
    // The revisions the UI passes, among them HEAD.
    expect(await getLog(t.repo, { refs: ['--branches', '--remotes', '--tags', 'HEAD'] })).toEqual([])
    expect(await getLog(t.repo, { refs: ['HEAD'] })).toEqual([])
  })

  it('lists a linear history newest first with every commit field', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const first = await t.commit('first commit\n\nwith a body\n', '2024-01-01 10:00:00 +0000')
    await t.write('b.txt', 'b\n')
    const second = await t.commit('second commit', '2024-01-02 10:00:00 +0000')

    expect(await getLog(t.repo)).toEqual([
      {
        sha: second,
        parents: [first],
        author: { name: 'Ada Author', email: 'ada@example.com' },
        authorDate: Date.UTC(2024, 0, 2, 10),
        committer: { name: 'Cal Committer', email: 'cal@example.com' },
        commitDate: Date.UTC(2024, 0, 2, 10),
        message: 'second commit',
        summary: 'second commit',
        body: '',
      },
      {
        sha: first,
        parents: [],
        author: { name: 'Ada Author', email: 'ada@example.com' },
        authorDate: Date.UTC(2024, 0, 1, 10),
        committer: { name: 'Cal Committer', email: 'cal@example.com' },
        commitDate: Date.UTC(2024, 0, 1, 10),
        message: 'first commit\n\nwith a body',
        summary: 'first commit',
        body: 'with a body',
      },
    ])
  })

  it('keeps messages verbatim, whatever their line endings and blank lines', async () => {
    const t = await createTempRepo()
    const cases = [
      { name: 'crlf', text: 'crlf subject\r\n\r\ncrlf body\r\n', message: 'crlf subject\r\n\r\ncrlf body', summary: 'crlf subject', body: 'crlf body' },
      { name: 'crlf-body', text: 'subject\r\nbody line\r\nsecond\r\n', message: 'subject\r\nbody line\r\nsecond', summary: 'subject', body: 'body line\r\nsecond' },
      { name: 'blanks', text: 'trailing blanks\n\n\n\n', message: 'trailing blanks', summary: 'trailing blanks', body: '' },
      { name: 'nonl', text: 'no newline at end', message: 'no newline at end', summary: 'no newline at end', body: '' },
      { name: 'leading', text: '   leading spaces\n\ttabbed body\n', message: 'leading spaces\n\ttabbed body', summary: 'leading spaces', body: 'tabbed body' },
      { name: 'interior', text: 'subject\n\n\nbody after two blank lines\n', message: 'subject\n\n\nbody after two blank lines', summary: 'subject', body: 'body after two blank lines' },
      { name: 'unicode', text: 'ünïcödé ✓ subject\nbody 🎉\n', message: 'ünïcödé ✓ subject\nbody 🎉', summary: 'ünïcödé ✓ subject', body: 'body 🎉' },
      // The field separator inside a message is still part of the message.
      { name: 'separator', text: 'has \x01 a separator inside\n', message: 'has \x01 a separator inside', summary: 'has \x01 a separator inside', body: '' },
    ]
    for (const { name, text } of cases) {
      await t.write(`${name}.txt`, name)
      await commitVerbatim(t, text)
    }

    const log = await getLog(t.repo)
    expect(log.map((commit) => commit.summary)).toEqual(cases.map((entry) => entry.summary).reverse())
    for (const [index, entry] of [...cases].reverse().entries()) {
      expect(log[index], entry.name).toMatchObject({ message: entry.message, summary: entry.summary, body: entry.body })
    }
  })

  it('never lists a parent before its children, whatever the timestamps', async () => {
    const { t, a, b, c, m } = await skewedHistory()
    const log = await getLog(t.repo)
    // The scenario really is skewed: the parent is newer than its children.
    const dates = new Map(log.map((commit) => [commit.sha, commit.commitDate]))
    expect(dates.get(a)!).toBeGreaterThan(dates.get(c)!)
    expect(dates.get(a)!).toBeGreaterThan(dates.get(m)!)
    expect(log.map((commit) => commit.sha)).toEqual([m, b, c, a])
    expect(log[0].parents).toEqual([b, c])
  })

  it('keeps the order when the log is cut or paged', async () => {
    const { t, a, b, c, m } = await skewedHistory()
    const shas = async (options: Parameters<typeof getLog>[1]) => (await getLog(t.repo, options)).map((commit) => commit.sha)
    expect(await shas({ limit: 2 })).toEqual([m, b])
    expect(await shas({ skip: 1 })).toEqual([b, c, a])
    expect(await shas({ skip: 1, limit: 2 })).toEqual([b, c])
    expect(await shas({ skip: 10 })).toEqual([])
  })

  it('lists every parent of a merge, and of an octopus merge', async () => {
    const t = await createTempRepo()
    await t.write('base.txt', 'base\n')
    const base = await t.commit('base', '2024-01-01 10:00:00 +0000')
    const tips: string[] = []
    for (const branch of ['one', 'two']) {
      await t.git(['checkout', '-q', '-b', branch, 'main'])
      await t.write(`${branch}.txt`, branch)
      tips.push(await t.commit(branch, '2024-01-02 10:00:00 +0000'))
    }
    await t.git(['checkout', '-q', 'main'])
    await t.write('main.txt', 'main')
    const ours = await t.commit('ours', '2024-01-03 10:00:00 +0000')
    const octopus = (await t.repo.run(['commit-tree', 'HEAD^{tree}', '-p', ours, '-p', tips[0], '-p', tips[1], '-m', 'octopus'])).stdout.trim()
    await t.git(['update-ref', 'refs/heads/main', octopus])

    const bySha = new Map((await getLog(t.repo)).map((commit) => [commit.sha, commit]))
    expect(bySha.get(octopus)!.parents).toEqual([ours, ...tips])
    expect(bySha.get(tips[0])!.parents).toEqual([base])
    expect(bySha.get(base)!.parents).toEqual([])
  })

  it('walks branches, remote branches, tags and a detached HEAD by default, but not the stash', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const root = await t.commit('root', '2024-01-01 10:00:00 +0000')
    await t.git(['checkout', '-q', '-b', 'feature'])
    await t.write('f.txt', 'f\n')
    const feature = await t.commit('feature work', '2024-01-02 10:00:00 +0000')
    await t.git(['tag', '-a', 'v1', '-m', 'v1', 'feature'])
    await t.git(['checkout', '-q', '--detach', 'main'])
    await t.write('d.txt', 'd\n')
    const detached = await t.commit('detached work', '2024-01-03 10:00:00 +0000')
    const origin = await createTempRepo({ bare: true })
    await t.git(['remote', 'add', 'origin', origin.dir])
    await t.git(['push', '-q', 'origin', 'main'])
    await t.write('a.txt', 'dirty\n')
    await t.git(['stash', 'push', '-q'])
    const stash = (await t.git(['rev-parse', 'refs/stash'])).trim()
    const stashIndex = (await t.git(['rev-parse', 'refs/stash^2'])).trim()

    const shas = async (refs?: string[]) => (await getLog(t.repo, { refs })).map((commit) => commit.sha)
    // Most recent first: HEAD, the feature branch, the root.
    expect(await shas()).toEqual([detached, feature, root])
    // The revisions the UI passes behave the same, with the stash added.
    expect(await shas(['--branches', '--remotes', '--tags', 'HEAD'])).toEqual([detached, feature, root])
    expect(await shas(['--branches', '--remotes', '--tags', 'HEAD', stash])).toEqual([stash, stashIndex, detached, feature, root])
  })

  it('walks only the revisions it is given', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const root = await t.commit('root', '2024-01-01 10:00:00 +0000')
    await t.write('b.txt', 'b\n')
    const second = await t.commit('second', '2024-01-02 10:00:00 +0000')
    await t.git(['checkout', '-q', '-b', 'feature'])
    await t.write('f.txt', 'f\n')
    const feature = await t.commit('feature', '2024-01-03 10:00:00 +0000')
    await t.git(['tag', 'v1', 'main'])
    await t.git(['checkout', '-q', '--detach', 'HEAD'])

    const shas = async (refs: string[]) => (await getLog(t.repo, { refs })).map((commit) => commit.sha)
    expect(await shas(['main'])).toEqual([second, root])
    expect(await shas(['--branches'])).toEqual([feature, second, root])
    expect(await shas(['v1'])).toEqual([second, root])
    expect(await shas(['main..feature'])).toEqual([feature])
    expect(await shas(['HEAD'])).toEqual([feature, second, root])
  })

  it('lists the other branches of an unborn branch', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const root = await t.commit('root')
    await t.git(['checkout', '-q', '--orphan', 'fresh'])
    expect(await getLog(t.repo)).toMatchObject([{ sha: root }])
    expect(await getLog(t.repo, { refs: ['--branches', '--remotes', '--tags', 'HEAD'] })).toMatchObject([{ sha: root }])
    // Nothing is left to walk once HEAD is dropped.
    expect(await getLog(t.repo, { refs: ['HEAD'] })).toEqual([])
  })

  it('drops a revision that no longer resolves and lists the rest', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const root = await t.commit('root', '2024-01-01 10:00:00 +0000')
    await t.write('b.txt', 'b\n')
    const second = await t.commit('second', '2024-01-02 10:00:00 +0000')
    // A stash dropped since it was listed, as far as the caller knows.
    const gone = '0123456789abcdef0123456789abcdef01234567'
    expect(await getLog(t.repo, { refs: ['main', gone] })).toMatchObject([{ sha: second }, { sha: root }])
    expect(await getLog(t.repo, { refs: ['--branches', gone, 'HEAD'] })).toMatchObject([{ sha: second }, { sha: root }])
    // Only a revision that never existed leaves nothing to show.
    expect(await getLog(t.repo, { refs: [gone] })).toEqual([])
  })

  it('filters by paths', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const root = await t.commit('root', '2024-01-01 10:00:00 +0000')
    await t.write('dir with space/f ünï.txt', 'ünï\n')
    const spaced = await t.commit('spaced', '2024-01-02 10:00:00 +0000')
    await t.write('b.txt', 'b\n')
    await t.commit('third', '2024-01-03 10:00:00 +0000')

    const shas = async (paths: string[]) => (await getLog(t.repo, { paths })).map((commit) => commit.sha)
    expect(await shas(['a.txt'])).toEqual([root])
    expect(await shas(['dir with space/f ünï.txt'])).toEqual([spaced])
    expect(await shas(['dir with space'])).toEqual([spaced])
    expect(await shas(['a.txt', 'b.txt'])).toHaveLength(2)
    expect(await shas(['never committed.txt'])).toEqual([])
    // A path called like a revision is still a path.
    expect(await shas(['HEAD'])).toEqual([])
  })

  it('filters by author, message and dates', async () => {
    const t = await createTempRepo()
    // One commit a month: alpha in January, beta in February, gamma in March.
    await t.write('a.txt', 'a\n')
    const alpha = await t.commit('Add alpha module', '2024-01-15 10:00:00 +0000')
    await t.write('b.txt', 'b\n')
    await t.repo.run(['add', '-A'])
    const february = '2024-02-15 10:00:00 +0000'
    await t.repo.run(['commit', '-q', '--author=Bob Builder <bob@example.com>', '-m', 'Fix beta module'], {
      env: { GIT_AUTHOR_DATE: february, GIT_COMMITTER_DATE: february },
    })
    const beta = (await t.git(['rev-parse', 'HEAD'])).trim()
    await t.write('c.txt', 'c\n')
    const gamma = await t.commit('Refactor gamma', '2024-03-15 10:00:00 +0000')

    const shas = async (options: Parameters<typeof getLog>[1]) => (await getLog(t.repo, options)).map((commit) => commit.sha)
    // The author filter matches the name and the email in the header.
    expect(await shas({ author: 'Bob' })).toEqual([beta])
    expect(await shas({ author: 'bob@example.com' })).toEqual([beta])
    expect(await shas({ author: 'nobody' })).toEqual([])
    // The message filter is a case-sensitive regular expression.
    expect(await shas({ message: 'be.a' })).toEqual([beta])
    expect(await shas({ message: '^Add' })).toEqual([alpha])
    expect(await shas({ message: '^add' })).toEqual([])
    expect(await shas({ message: 'mo[a-z]ule' })).toEqual([beta, alpha])
    // Dates bound the walk by commit date.
    expect(await shas({ since: '2024-02-01T00:00:00Z' })).toEqual([gamma, beta])
    expect(await shas({ until: '2024-02-01T00:00:00Z' })).toEqual([alpha])
    expect(await shas({ until: '2024-02-15T10:00:00Z' })).toEqual([beta, alpha])
    expect(await shas({ since: '2024-02-01T00:00:00Z', until: '2024-03-01T00:00:00Z' })).toEqual([beta])
    expect(await shas({ author: 'ada', since: '2024-02-01T00:00:00Z' })).toEqual([gamma])
  })

  it('skips merges and follows the first parent on request', async () => {
    const { t, a, b, c, m } = await skewedHistory()
    const shas = async (options: Parameters<typeof getLog>[1]) => (await getLog(t.repo, options)).map((commit) => commit.sha)
    expect(await shas({ noMerges: true })).toEqual([b, c, a])
    expect(await shas({ firstParent: true, refs: ['main'] })).toEqual([m, b, a])
    // Only the parents followed are limited: a branch tip is a starting point of its own.
    expect(await shas({ firstParent: true })).toEqual([m, b, c, a])
  })

  it('rejects with a GitError outside a repository', async () => {
    const t = await createTempRepo({ init: false })
    const dir = path.join(t.dir, '.git')
    const outside = new Repo({ rootDir: t.dir, gitDir: dir, commonDir: dir, isBare: false, isLinkedWorktree: false, env: t.env })
    await expect(getLog(outside)).rejects.toBeInstanceOf(GitError)
    await expect(searchCommits(outside, { text: 'x' })).rejects.toBeInstanceOf(GitError)
  })
})

describe('getCommit', () => {
  it('resolves a commit by sha, ref, abbreviation, tag and expression', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const root = await t.commit('root commit', '2024-01-01 10:00:00 +0000')
    await t.write('b.txt', 'b\n')
    const second = await t.commit('second commit\n\nbody', '2024-01-02 10:00:00 +0000')
    await t.git(['tag', '-a', 'v1', '-m', 'tag message', 'HEAD~1'])

    const expected = {
      sha: second,
      parents: [root],
      author: { name: 'Ada Author', email: 'ada@example.com' },
      authorDate: Date.UTC(2024, 0, 2, 10),
      committer: { name: 'Cal Committer', email: 'cal@example.com' },
      commitDate: Date.UTC(2024, 0, 2, 10),
      message: 'second commit\n\nbody',
      summary: 'second commit',
      body: 'body',
    }
    expect(await getCommit(t.repo, second)).toEqual(expected)
    expect(await getCommit(t.repo, second.slice(0, 7))).toEqual(expected)
    expect(await getCommit(t.repo, 'main')).toEqual(expected)
    expect(await getCommit(t.repo, 'HEAD')).toEqual(expected)
    expect(await getCommit(t.repo, 'HEAD~1')).toMatchObject({ sha: root })
    expect(await getCommit(t.repo, 'main^{commit}')).toEqual(expected)
    // An annotated tag resolves to the commit it points at.
    expect(await getCommit(t.repo, 'v1')).toMatchObject({ sha: root, summary: 'root commit' })
  })

  it('returns null for anything that is not a commit', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    await t.commit('root')
    for (const rev of ['no such revision', '', '-5', '--all', 'HEAD~99', 'HEAD:a.txt', 'ffffffffffffffffffffffffffffffffffffffff']) {
      expect(await getCommit(t.repo, rev), JSON.stringify(rev)).toBeNull()
    }
  })

  it('returns null on an unborn branch', async () => {
    const t = await createTempRepo()
    expect(await getCommit(t.repo, 'HEAD')).toBeNull()
    expect(await getCommit(t.repo, 'main')).toBeNull()
  })
})

describe('revParse', () => {
  it('resolves revisions to full commit shas', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const root = await t.commit('root')
    await t.write('b.txt', 'b\n')
    const second = await t.commit('second')
    await t.git(['tag', '-a', 'v1', '-m', 'x', 'HEAD~1'])

    expect(await revParse(t.repo, 'HEAD')).toBe(second)
    expect(await revParse(t.repo, 'main')).toBe(second)
    expect(await revParse(t.repo, second.slice(0, 4))).toBe(second)
    expect(await revParse(t.repo, second.toUpperCase())).toBe(second)
    // Peeled to the commit, not the tag object.
    expect(await revParse(t.repo, 'v1')).toBe(root)
    expect(await revParse(t.repo, 'HEAD^')).toBe(root)
  })

  it('returns null for what does not resolve to a commit', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    await t.commit('root')
    const blob = (await t.git(['rev-parse', 'HEAD:a.txt'])).trim()
    for (const rev of ['nope', '', '-x', 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', 'HEAD~5', blob, 'HEAD:a.txt', 'HEAD^{tree}']) {
      expect(await revParse(t.repo, rev), JSON.stringify(rev)).toBeNull()
    }
  })

  it('returns null while the branch is unborn', async () => {
    const t = await createTempRepo()
    expect(await revParse(t.repo, 'HEAD')).toBeNull()
  })
})

describe('formatPatch', () => {
  it('writes one commit as a patch that git applies back onto its parent', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'one\n')
    await t.commit('root')
    await t.write('a.txt', 'two\n')
    await t.write('b.bin', '\0\x01binary\n')
    const sha = await t.commit('Change a and add b')

    const patch = await formatPatch(t.repo, sha)
    expect(patch).toContain('Subject: [PATCH] Change a and add b')
    expect(patch).toContain('GIT binary patch')

    await t.git(['reset', '-q', '--hard', 'HEAD~1'])
    await t.write('change.patch', patch)
    await t.git(['am', '-q', 'change.patch'])
    expect(await t.read('a.txt')).toBe('two\n')
    expect(await t.exists('b.bin')).toBe(true)
  })
})

describe('isAncestor', () => {
  it('is true for an ancestor and for a commit itself', async () => {
    const { t, a, b, m } = await skewedHistory()
    expect(await isAncestor(t.repo, a, m)).toBe(true)
    expect(await isAncestor(t.repo, b, m)).toBe(true)
    expect(await isAncestor(t.repo, m, m)).toBe(true)
    expect(await isAncestor(t.repo, 'HEAD', 'main')).toBe(true)
  })

  it('is false for a descendant and for a commit on another branch', async () => {
    const { t, b, c, m } = await skewedHistory()
    expect(await isAncestor(t.repo, m, b)).toBe(false)
    expect(await isAncestor(t.repo, b, c)).toBe(false)
    expect(await isAncestor(t.repo, c, b)).toBe(false)
  })

  it('rejects for a revision that does not resolve', async () => {
    const { t, a } = await skewedHistory()
    await expect(isAncestor(t.repo, a, 'nope')).rejects.toBeInstanceOf(GitError)
    await expect(isAncestor(t.repo, 'nope', a)).rejects.toBeInstanceOf(GitError)
  })
})

describe('mergeBase', () => {
  it('finds the commit two branches fork from', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const root = await t.commit('root')
    await t.write('b.txt', 'b\n')
    const base = await t.commit('base')
    await t.git(['checkout', '-q', '-b', 'feature'])
    await t.write('f.txt', 'f\n')
    await t.commit('feature work')
    await t.git(['checkout', '-q', 'main'])
    await t.write('m.txt', 'm\n')
    await t.commit('main work')

    expect(await mergeBase(t.repo, 'main', 'feature')).toBe(base)
    expect(await mergeBase(t.repo, 'feature', 'main')).toBe(base)
    // A commit is its own base, also with an ancestor of it.
    expect(await mergeBase(t.repo, 'main', 'main')).toBe((await t.git(['rev-parse', 'main'])).trim())
    expect(await mergeBase(t.repo, 'main', root)).toBe(root)
  })

  it('returns null for unrelated histories', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    await t.commit('first root')
    await t.git(['checkout', '-q', '--orphan', 'independent'])
    await t.remove('a.txt')
    await t.write('o.txt', 'o\n')
    await t.commit('second root')
    expect(await mergeBase(t.repo, 'main', 'independent')).toBeNull()
  })

  it('rejects for a revision that does not resolve', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    await t.commit('root')
    await expect(mergeBase(t.repo, 'main', 'nope')).rejects.toBeInstanceOf(GitError)
  })
})

describe('listRevRange', () => {
  it('lists the commits of a range, most recent first', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const root = await t.commit('root', '2024-01-01 10:00:00 +0000')
    await t.write('b.txt', 'b\n')
    const base = await t.commit('base', '2024-01-02 10:00:00 +0000')
    await t.git(['checkout', '-q', '-b', 'feature'])
    await t.write('f.txt', 'f\n')
    const feature = await t.commit('feature work', '2024-01-03 10:00:00 +0000')
    await t.git(['checkout', '-q', '-b', 'topic', 'main'])
    await t.write('t.txt', 't\n')
    const topic = await t.commit('topic work', '2024-01-04 10:00:00 +0000')
    await t.git(['checkout', '-q', 'feature'])
    // The merge brings the topic commits onto the feature branch.
    await t.git(['merge', '--no-ff', '-q', 'topic'])
    const merge = (await t.git(['rev-parse', 'HEAD'])).trim()

    expect(await listRevRange(t.repo, 'main..feature')).toEqual([merge, topic, feature])
    // The symmetric difference has both branches, the merge on top.
    expect(await listRevRange(t.repo, `${base}...feature`)).toEqual([merge, topic, feature])
    expect(await listRevRange(t.repo, `${base}...feature`, { noMerges: true })).toEqual([topic, feature])
    expect(await listRevRange(t.repo, 'feature..main')).toEqual([])
    expect(await listRevRange(t.repo, 'feature')).toEqual([merge, topic, feature, base, root])
  })

  it('rejects for a range that does not resolve', async () => {
    const t = await createTempRepo()
    await expect(listRevRange(t.repo, 'main..feature')).rejects.toBeInstanceOf(GitError)
    await expect(listRevRange(t.repo, 'nope..HEAD')).rejects.toBeInstanceOf(GitError)
  })
})

/** Three commits by two authors with messages that suit a text search. */
async function searchable() {
  return searchableShared!
}

/**
 * A chain of 2000 commits and 20000 blobs made by one `git fast-import` run.
 * With that many objects some commits share the first four digits of their
 * names, and some blob shares them with a commit.
 */
async function mineObjects(t: TestRepo): Promise<{ commits: string[]; blobs: string[] }> {
  const stream: string[] = []
  for (let index = 0; index < 2000; index++) {
    stream.push(
      [
        'commit refs/heads/mined',
        `mark :${index + 1}`,
        'author Ada Author <ada@example.com> 1700000000 +0000',
        'committer Cal Committer <cal@example.com> 1700000000 +0000',
        `data ${`mined ${index}`.length}`,
        `mined ${index}`,
        ...(index > 0 ? [`from :${index}`] : []),
        // A commit command ends with an optional empty line.
        '',
      ].join('\n'),
    )
  }
  for (let index = 0; index < 20000; index++) {
    stream.push(['blob', `mark :${2001 + index}`, `data ${`blob ${index}`.length}`, `blob ${index}`].join('\n'))
  }
  const marks = path.join(t.dir, 'marks')
  await t.repo.run(['fast-import', '--quiet', `--export-marks=${marks}`], { input: `${stream.join('\n')}\n` })
  const exported = new Map((await t.read('marks')).trim().split('\n').map((line) => line.split(' ') as [string, string]))
  return {
    commits: Array.from({ length: 2000 }, (_, index) => exported.get(`:${index + 1}`)!),
    blobs: Array.from({ length: 20000 }, (_, index) => exported.get(`:${2001 + index}`)!),
  }
}

describe('searchCommits', () => {
  it('finds commit messages, most recent first', async () => {
    const { t, alpha, beta } = await searchable()
    const shas = async (text: string) => (await searchCommits(t.repo, { text })).map((commit) => commit.sha)
    // Case does not matter.
    expect(await shas('add')).toEqual([beta, alpha])
    expect(await shas('FEATURE')).toEqual([beta])
    expect(await shas('module')).toEqual([alpha])
    expect(await shas('nothing matches this')).toEqual([])
  })

  it('treats the text as literal, never as a regular expression', async () => {
    const { t, brackets } = await searchable()
    expect(await searchCommits(t.repo, { text: '[wiki]' })).toMatchObject([{ sha: brackets }])
    // As regular expressions these would fail or match every commit; literally they match what they say.
    for (const text of ['[', '(', '(again)', 'Fix [']) {
      expect(await searchCommits(t.repo, { text }), text).toMatchObject([{ sha: brackets }])
    }
    for (const text of ['.', '.*', 'a|b', '\\']) {
      expect(await searchCommits(t.repo, { text }), text).toEqual([])
    }
  })

  it('narrows by author and by date', async () => {
    const { t, alpha, beta, brackets } = await searchable()
    const shas = async (query: Parameters<typeof searchCommits>[1]) => (await searchCommits(t.repo, query)).map((commit) => commit.sha)
    expect(await shas({ author: 'bob' })).toEqual([beta])
    expect(await shas({ author: 'BUILDER' })).toEqual([beta])
    // Author and message both have to match.
    expect(await shas({ author: 'bob', text: 'add' })).toEqual([beta])
    expect(await shas({ author: 'ada', text: 'beta' })).toEqual([])
    expect(await shas({ text: 'fix', since: '2024-03-01T00:00:00Z' })).toEqual([brackets])
    expect(await shas({ text: 'fix', until: '2024-03-01T00:00:00Z' })).toEqual([])
    // Only the dated commit is before the cutoff, the others were made after it.
    expect(await shas({ text: 'add', until: '2024-03-01T00:00:00Z' })).toEqual([alpha])
    expect(await shas({ text: 'add', since: '2024-03-01T00:00:00Z' })).toEqual([beta])
    expect(await shas({ author: 'ada', since: '2024-02-01T00:00:00Z' })).toEqual([brackets])
  })

  it('limits the number of results', async () => {
    const { t, beta } = await searchable()
    expect(await searchCommits(t.repo, { text: 'add', limit: 1 })).toMatchObject([{ sha: beta }])
    expect(await searchCommits(t.repo, { text: 'add', limit: 0 })).toEqual([])
  })

  it('finds a commit by full and abbreviated sha', async () => {
    const { t, beta } = await searchable()
    for (const sha of [beta, beta.slice(0, 7), beta.slice(0, 4), beta.slice(0, 7).toUpperCase()]) {
      expect(await searchCommits(t.repo, { sha }), sha).toMatchObject([{ sha: beta }])
    }
  })

  it('returns nothing for a sha that matches no commit', async () => {
    const { t } = await searchable()
    const blob = (await t.git(['rev-parse', 'HEAD:c.txt'])).trim()
    const tag = (await t.git(['rev-parse', 'v1'])).trim()
    // Garbage, too short, a blob and the object of an annotated tag are no commit.
    for (const sha of [undefined, '', 'zzzz', 'xyz', '123', 'not-a-sha', 'abcdefgh', blob, tag]) {
      expect(await searchCommits(t.repo, { sha }), String(sha)).toEqual([])
    }
  })

  it('returns nothing for an empty query or an unborn branch', async () => {
    const { t } = await searchable()
    expect(await searchCommits(t.repo, {})).toEqual([])
    const empty = await createTempRepo()
    expect(await searchCommits(empty.repo, { text: 'add' })).toEqual([])
    expect(await searchCommits(empty.repo, { sha: 'abcd' })).toEqual([])
  })

  it('combines a text search with a sha', async () => {
    const { t, alpha, brackets } = await searchable()
    // Most recent first, whichever lookup found the commit.
    expect(await searchCommits(t.repo, { text: 'alpha', sha: brackets.slice(0, 7) })).toMatchObject([{ sha: brackets }, { sha: alpha }])
  })

  it('finds every commit that shares an abbreviated sha', async () => {
    const t = await createTempRepo()
    const { commits, blobs } = await mineObjects(t)
    const sharing = new Map<string, string[]>()
    for (const sha of commits) sharing.set(sha.slice(0, 4), [...(sharing.get(sha.slice(0, 4)) ?? []), sha])
    const [prefix, expected] = [...sharing].find(([, shas]) => shas.length > 1)!

    const found = await searchCommits(t.repo, { sha: prefix })
    expect(found.map((commit) => commit.sha).sort()).toEqual([...expected].sort())
    expect(found.every((commit) => commit.summary.startsWith('mined '))).toBe(true)

    // A blob that shares the digits is not a commit.
    const withBlob = blobs.map((blob) => blob.slice(0, 4)).find((digits) => sharing.has(digits))!
    expect((await searchCommits(t.repo, { sha: withBlob })).map((commit) => commit.sha).sort()).toEqual([...sharing.get(withBlob)!].sort())
  }, 60000)

  it('finds commits across all linked worktrees from any worktree', async () => {
    const t = await createTempRepo()
    await t.write('base.txt', 'base\n')
    await t.commit('Base commit', '2024-01-01 10:00:00 +0000')

    const wtBranch = path.join(t.dir, '..', `${path.basename(t.dir)}-wt-branch`)
    const wtDetached = path.join(t.dir, '..', `${path.basename(t.dir)}-wt-detached`)
    onTestFinished(() => fs.rm(wtBranch, { recursive: true, force: true }))
    onTestFinished(() => fs.rm(wtDetached, { recursive: true, force: true }))

    await t.git(['worktree', 'add', '-q', '-b', 'linked-feature', wtBranch])
    await fs.writeFile(path.join(wtBranch, 'feature.txt'), 'feature\n')
    await t.git(['add', '-A'], wtBranch)
    await t.git(['commit', '-q', '-m', 'Linked worktree feature commit'], wtBranch)
    const branchSha = (await t.git(['rev-parse', 'HEAD'], wtBranch)).trim()

    await t.git(['worktree', 'add', '-q', '--detach', wtDetached, 'HEAD'])
    await fs.writeFile(path.join(wtDetached, 'detached.txt'), 'detached\n')
    await t.git(['add', '-A'], wtDetached)
    await t.git(['commit', '-q', '-m', 'Detached worktree commit'], wtDetached)
    const detachedSha = (await t.git(['rev-parse', 'HEAD'], wtDetached)).trim()

    const linkedRepo = (await openRepo(wtBranch, { env: t.env }))!
    expect(linkedRepo.isLinkedWorktree).toBe(true)

    const fromMain = (await searchCommits(t.repo, { text: 'worktree' })).map((commit) => commit.sha).sort()
    const fromLinked = (await searchCommits(linkedRepo, { text: 'worktree' })).map((commit) => commit.sha).sort()
    expect(fromMain).toEqual([branchSha, detachedSha].sort())
    expect(fromLinked).toEqual([branchSha, detachedSha].sort())
  })

  it('searches across username, email, commit hash, and message using query expressions', async () => {
    const { t, alpha, beta, brackets } = await searchable()
    const shas = async (query: string, regex?: boolean) =>
      (await searchCommits(t.repo, { query, regex })).map((commit) => commit.sha)

    // Author name & email
    expect(await shas('Bob Builder')).toEqual([beta])
    expect(await shas('bob@example.com')).toEqual([beta])
    expect(await shas('ada@example.com')).toEqual([brackets, alpha])

    // Committer name/email when distinct from author
    expect(await shas('Cal Committer')).toEqual([beta, brackets, alpha])
    expect(await shas('cal@example.com')).toEqual([beta, brackets, alpha])

    // Full and abbreviated SHA
    expect(await shas(beta)).toEqual([beta])
    expect(await shas(beta.slice(0, 7))).toEqual([beta])
    expect(await shas(alpha.slice(0, 4).toUpperCase())).toEqual([alpha])

    // Glob expressions
    expect(await shas('*@example.com')).toEqual([beta, brackets, alpha])
    expect(await shas('bob*')).toEqual([beta])
    expect(await shas('{Add,Fix}*')).toEqual([beta, brackets, alpha])
    expect(await shas(`${beta.slice(0, 5)}*`)).toEqual([beta])
    expect(await shas('ada@* !fix')).toEqual([alpha])

    // Inline /regex/flags and explicit regex mode
    expect(await shas('/^Add (alpha|beta)/i')).toEqual([beta, alpha])
    expect(await shas('/FEATURE/')).toEqual([beta])
    expect(await shas('/feature/')).toEqual([])
    expect(await shas('^(Add|Fix).*', true)).toEqual([beta, brackets, alpha])
    expect(await shas('bob@example\\.com$', true)).toEqual([beta])

    // Invalid regex rejects cleanly with descriptive error
    await expect(searchCommits(t.repo, { query: '[unclosed', regex: true })).rejects.toThrow(/Invalid regular expression/)
    await expect(searchCommits(t.repo, { query: '/[unclosed/' })).rejects.toThrow(/Invalid regular expression/)

    // Respects limit and returns [] on empty query or unborn repo
    expect(await searchCommits(t.repo, { query: 'add', limit: 1 })).toMatchObject([{ sha: beta }])
    expect(await searchCommits(t.repo, { query: '   ' })).toEqual([])
    const empty = await createTempRepo()
    expect(await searchCommits(empty.repo, { query: 'ada@example.com' })).toEqual([])
  })

  it('scopes searchCommits to provided refs and returns [] for empty refs', async () => {
    const t = await createTempRepo()
    await t.write('base.txt', 'base\n')
    const base = await t.commit('fix: base commit')
    const mainBranch = (await t.git(['branch', '--show-current'])).trim()
    await t.git(['checkout', '-q', '-b', 'feature'])
    await t.write('feature.txt', 'feature\n')
    const feature = await t.commit('fix: feature commit')
    await t.git(['checkout', '-q', mainBranch])

    expect((await searchCommits(t.repo, { query: 'fix', refs: [mainBranch] })).map((c) => c.sha)).toEqual([base])
    expect((await searchCommits(t.repo, { query: 'fix', refs: ['feature'] })).map((c) => c.sha)).toEqual([feature, base])
    expect(await searchCommits(t.repo, { query: feature.slice(0, 7), refs: [mainBranch] })).toEqual([])
    expect(await searchCommits(t.repo, { query: 'fix', refs: [] })).toEqual([])
  })
})

describe('getLog with refs hidden from a selector', () => {
  let branchesTemplate: RepoTemplate<{ base: string; feature: string; release: string }> | null = null

  beforeAll(async () => {
    branchesTemplate = await createRepoTemplate(async (t) => {
      await t.write('base.txt', 'base\n')
      const base = await t.commit('base')
      await t.git(['tag', 'v1'])
      await t.git(['checkout', '-q', '-b', 'feature'])
      await t.write('feature.txt', 'feature\n')
      const feature = await t.commit('feature')
      await t.git(['checkout', '-q', '-b', 'release', 'main'])
      await t.write('release.txt', 'release\n')
      const release = await t.commit('release')
      await t.git(['checkout', '-q', 'main'])
      return { base, feature, release }
    })
  })

  afterAll(async () => {
    await branchesTemplate?.cleanup()
    branchesTemplate = null
  })

  // A branch, a tag and a branch of another name on a shared base, as a graph with something to hide.
  function sharedBranches() {
    return { t: branchesTemplate!.template, ...branchesTemplate!.data }
  }

  async function branches() {
    const t = await branchesTemplate!.clone()
    return { t, ...branchesTemplate!.data }
  }

  it('leaves a branch out of --branches without taking the history it shares', async () => {
    const { t, base, feature, release } = sharedBranches()
    const subjects = async (refs: string[]) => (await getLog(t.repo, { refs })).map((commit) => commit.sha)
    // Excluding the ref the obvious way takes every commit reachable from it, the base included.
    expect(await subjects(['--branches', '--tags', 'HEAD', '^refs/heads/feature'])).toEqual([release])
    expect((await subjects(['--exclude=feature', '--branches', '--tags', 'HEAD'])).sort()).toEqual([release, base].sort())
    expect(await subjects(['--exclude=feature', '--branches', '--tags', 'HEAD'])).not.toContain(feature)
  })

  it('leaves every branch out when the pattern covers the kind, and the checked-out history stays', async () => {
    const { t, base } = sharedBranches()
    const subjects = async (refs: string[]) => (await getLog(t.repo, { refs })).map((commit) => commit.sha)
    // With the tag gone too, only what HEAD reaches is walked.
    expect((await subjects(['--exclude=*', '--branches', '--exclude=*', '--tags'])).length).toBe(0)
    expect(await subjects(['--exclude=*', '--branches', '--exclude=*', '--tags', 'HEAD'])).toEqual([base])
  })

  it('walks only what a selector with a pattern stands for', async () => {
    const { t, base, release } = await branches()
    await t.git(['update-ref', 'refs/remotes/origin/main', 'main'])
    await t.git(['update-ref', 'refs/remotes/origin/release', 'release'])
    await t.git(['update-ref', 'refs/remotes/upstream/main', 'main'])
    const subjects = async (refs: string[]) => (await getLog(t.repo, { refs })).map((commit) => commit.sha)
    expect((await subjects(['--remotes=origin/*'])).sort()).toEqual([base, release].sort())
    expect(await subjects(['--exclude=origin/*', '--remotes'])).toEqual([base])
  })
})

describe('compareBranches', () => {
  it('returns empty sides when both refs point to the same commit', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const base = await t.commit('base', '2024-01-01 10:00:00 +0000')
    await t.git(['branch', 'copy'])

    expect(await compareBranches(t.repo, 'main', 'copy')).toEqual({
      base: 'main',
      compare: 'copy',
      baseSha: base,
      compareSha: base,
      mergeBase: base,
      ahead: [],
      behind: [],
      aheadTruncated: false,
      behindTruncated: false,
    })
  })

  it('lists linear ahead and behind commits with applied: false', async () => {
    const t = await createTempRepo()
    await t.write('base.txt', 'base\n')
    const base = await t.commit('base', '2024-01-01 10:00:00 +0000')
    await t.git(['checkout', '-q', '-b', 'feature'])
    await t.write('f1.txt', 'f1\n')
    const f1 = await t.commit('f1', '2024-01-02 10:00:00 +0000')
    await t.write('f2.txt', 'f2\n')
    const f2 = await t.commit('f2', '2024-01-03 10:00:00 +0000')

    const forward = await compareBranches(t.repo, 'main', 'feature')
    expect(forward.mergeBase).toBe(base)
    expect(forward.ahead.map((commit) => [commit.sha, commit.applied])).toEqual([
      [f2, false],
      [f1, false],
    ])
    expect(forward.behind).toEqual([])

    const reverse = await compareBranches(t.repo, 'feature', 'main')
    expect(reverse.mergeBase).toBe(base)
    expect(reverse.ahead).toEqual([])
    expect(reverse.behind.map((commit) => [commit.sha, commit.applied])).toEqual([
      [f2, false],
      [f1, false],
    ])
  })

  it('marks rebased and cherry-picked commits as applied while keeping unapplied commits unmarked', async () => {
    const t = await createTempRepo()
    await t.write('base.txt', 'base\n')
    const base = await t.commit('base', '2024-01-01 10:00:00 +0000')

    await t.git(['checkout', '-q', '-b', 'feature'])
    await t.write('shared.txt', 'shared change\n')
    const sharedFeature = await t.commit('shared change', '2024-01-02 10:00:00 +0000')
    await t.write('unique-feature.txt', 'feature only\n')
    const uniqueFeature = await t.commit('unique feature', '2024-01-03 10:00:00 +0000')

    await t.git(['checkout', '-q', 'main'])
    await t.write('main-only.txt', 'main only\n')
    const mainOnly = await t.commit('main only', '2024-01-04 10:00:00 +0000')
    // Apply the same patch with a different committer date/parent (simulating rebase or cherry-pick).
    await t.git(['cherry-pick', sharedFeature])
    const cherryPickedMain = (await t.git(['rev-parse', 'HEAD'])).trim()
    expect(cherryPickedMain).not.toBe(sharedFeature)

    const result = await compareBranches(t.repo, 'main', 'feature')
    expect(result.mergeBase).toBe(base)
    expect(result.ahead.map((commit) => ({ sha: commit.sha, summary: commit.summary, applied: commit.applied }))).toEqual([
      { sha: uniqueFeature, summary: 'unique feature', applied: false },
      { sha: sharedFeature, summary: 'shared change', applied: true },
    ])
    expect(result.behind.map((commit) => ({ sha: commit.sha, summary: commit.summary, applied: commit.applied }))).toEqual([
      { sha: cherryPickedMain, summary: 'shared change', applied: true },
      { sha: mainOnly, summary: 'main only', applied: false },
    ])
  })

  it('handles unrelated histories with mergeBase: null', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    const a = await t.commit('root a', '2024-01-01 10:00:00 +0000')
    await t.git(['checkout', '--orphan', 'orphan'])
    await t.git(['rm', '-rf', '-q', '.'])
    await t.write('b.txt', 'b\n')
    const b = await t.commit('root b', '2024-01-02 10:00:00 +0000')

    const result = await compareBranches(t.repo, 'main', 'orphan')
    expect(result.mergeBase).toBeNull()
    expect(result.ahead.map((commit) => commit.sha)).toEqual([b])
    expect(result.behind.map((commit) => commit.sha)).toEqual([a])
  })

  it('truncates per-side commits when limit is exceeded and sets truncation flags', async () => {
    const t = await createTempRepo()
    await t.write('base.txt', 'base\n')
    await t.commit('base', '2024-01-01 10:00:00 +0000')
    await t.git(['checkout', '-q', '-b', 'feature'])
    for (let i = 1; i <= 3; i++) {
      await t.write(`f${i}.txt`, `${i}\n`)
      await t.commit(`f${i}`, `2024-01-0${i + 1} 10:00:00 +0000`)
    }
    await t.git(['checkout', '-q', 'main'])
    await t.write('m1.txt', 'm1\n')
    await t.commit('m1', '2024-01-10 10:00:00 +0000')

    const limited = await compareBranches(t.repo, 'main', 'feature', { limit: 2 })
    expect(limited.ahead).toHaveLength(2)
    expect(limited.aheadTruncated).toBe(true)
    expect(limited.behind).toHaveLength(1)
    expect(limited.behindTruncated).toBe(false)
  })

  it('rejects unresolvable revisions or flag-like names with GitError', async () => {
    const t = await createTempRepo()
    await t.write('a.txt', 'a\n')
    await t.commit('base', '2024-01-01 10:00:00 +0000')

    await expect(compareBranches(t.repo, 'main', 'missing-branch')).rejects.toBeInstanceOf(GitError)
    await expect(compareBranches(t.repo, '--output=/tmp/x', 'main')).rejects.toBeInstanceOf(GitError)
  })
})
