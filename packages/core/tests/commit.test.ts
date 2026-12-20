import { promises as fs } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkSmartAmend, commit, getIdentity } from '../src/git/commit'
import { getOperation, merge } from '../src/git/integration'
import { GitError } from '../src/git/repo'
import { createTempRepo, type TestRepo } from './helpers'

/** Trimmed git output, for comparisons. */
const out = (r: TestRepo, args: string[]): Promise<string> => r.git(args).then((text) => text.trimEnd())

const head = (r: TestRepo): Promise<string> => out(r, ['rev-parse', 'HEAD'])

async function staged(): Promise<TestRepo> {
  const r = await createTempRepo()
  await r.write('a.txt', 'one\n')
  await r.commit('first')
  await r.write('a.txt', 'two\n')
  await r.git(['add', 'a.txt'])
  return r
}

describe('commit', () => {
  it('commits the staged changes and returns the new sha', async () => {
    const r = await staged()
    const sha = await commit(r.repo, { message: 'second\n\na body line\n' })
    expect(sha).toMatch(/^[0-9a-f]{40}$/)
    expect(await head(r)).toBe(sha)
    expect(await out(r, ['rev-list', '--count', 'HEAD'])).toBe('2')
    expect(await out(r, ['log', '-1', '--format=%s'])).toBe('second')
    expect(await out(r, ['log', '-1', '--format=%b'])).toBe('a body line')
    expect(await out(r, ['log', '-1', '--format=%an <%ae>, %cn <%ce>'])).toBe('Ada Author <ada@example.com>, Cal Committer <cal@example.com>')
    expect(await out(r, ['status', '--porcelain'])).toBe('')
    expect(await r.read('a.txt')).toBe('two\n')
  })

  it('passes the message through stdin untouched', async () => {
    const r = await staged()
    const message = '-n "quoted" `backticks` $HOME; rm -rf /\n\n\tTabbed ünïcødé ✅ <script>\n\nlast line'
    await commit(r.repo, { message })
    expect(await out(r, ['log', '-1', '--format=%B'])).toBe(message)
  })

  it('rejects an empty or whitespace-only message and leaves the changes staged', async () => {
    const r = await staged()
    const before = await head(r)
    for (const message of ['', '   \n\n\t\n']) {
      await expect(commit(r.repo, { message })).rejects.toBeInstanceOf(GitError)
      await expect(commit(r.repo, { message })).rejects.toThrow(/empty commit message/)
    }
    expect(await head(r)).toBe(before)
    expect(await out(r, ['status', '--porcelain'])).toBe('M  a.txt')
  })

  it('rejects when nothing is staged', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    const before = await head(r)
    await expect(commit(r.repo, { message: 'nothing' })).rejects.toBeInstanceOf(GitError)
    await expect(commit(r.repo, { message: 'nothing' })).rejects.toThrow(/nothing to commit/)
    expect(await head(r)).toBe(before)
  })

  it('amends the last commit and keeps its author and author date', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.git(['add', '-A'])
    await commit(r.repo, { message: 'first', date: '2020-01-01T00:00:00+00:00' })
    const first = await head(r)
    expect(await out(r, ['log', '-1', '--format=%at'])).toBe('1577836800')
    await r.write('a.txt', 'two\n')
    await r.git(['add', '-A'])

    const sha = await commit(r.repo, { message: 'rewritten', amend: true })
    expect(sha).not.toBe(first)
    expect(await head(r)).toBe(sha)
    expect(await out(r, ['rev-list', '--count', 'HEAD'])).toBe('1')
    expect(await out(r, ['log', '-1', '--format=%an <%ae> %at'])).toBe(`Ada Author <ada@example.com> ${Date.parse('2020-01-01T00:00:00Z') / 1000}`)
    expect(await out(r, ['log', '-1', '--format=%s'])).toBe('rewritten')
    expect(await r.read('a.txt')).toBe('two\n')
    expect(await out(r, ['status', '--porcelain'])).toBe('')
  })

  it('amends the message alone', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    const tree = await out(r, ['rev-parse', 'HEAD^{tree}'])
    await commit(r.repo, { message: 'new subject', amend: true })
    expect(await out(r, ['log', '-1', '--format=%s'])).toBe('new subject')
    expect(await out(r, ['rev-parse', 'HEAD^{tree}'])).toBe(tree)
  })

  it('rejects an empty message when amending instead of reusing the old one', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    const before = await head(r)
    await expect(commit(r.repo, { message: '', amend: true })).rejects.toThrow(/empty commit message/)
    expect(await out(r, ['log', '-1', '--format=%s'])).toBe('first')
    expect(await head(r)).toBe(before)
  })

  it('creates an empty commit only with allowEmpty', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    const tree = await out(r, ['rev-parse', 'HEAD^{tree}'])
    await expect(commit(r.repo, { message: 'empty' })).rejects.toThrow(/nothing to commit/)
    const sha = await commit(r.repo, { message: 'empty', allowEmpty: true })
    expect(await head(r)).toBe(sha)
    expect(await out(r, ['rev-list', '--count', 'HEAD'])).toBe('2')
    expect(await out(r, ['rev-parse', 'HEAD^{tree}'])).toBe(tree)
  })

  it('commits an in-progress merge with no staged diff without allowEmpty', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'base\n')
    await r.commit('base')
    const mainBranch = await out(r, ['branch', '--show-current'])

    await r.git(['checkout', '-q', '-b', 'feature'])
    await r.write('a.txt', 'theirs\n')
    await r.commit('feature change')
    const featureHead = await head(r)

    await r.git(['checkout', '-q', mainBranch])
    await r.write('a.txt', 'ours\n')
    await r.commit('main change')
    const mainHead = await head(r)
    const mainTree = await out(r, ['rev-parse', 'HEAD^{tree}'])

    const outcome = await merge(r.repo, { ref: 'feature' })
    expect(outcome).toMatchObject({ status: 'conflicts', conflicted: ['a.txt'] })
    const conflictedOp = await getOperation(r.repo)
    expect(conflictedOp).toMatchObject({ type: 'merge', heads: [featureHead], message: "Merge branch 'feature'", conflicted: ['a.txt'] })

    // Resolve the conflict to match HEAD so the index has no diff against HEAD.
    await r.write('a.txt', 'ours\n')
    await r.git(['add', 'a.txt'])
    expect(await out(r, ['status', '--porcelain'])).toBe('')
    expect(await out(r, ['diff', '--cached'])).toBe('')
    const readyOp = await getOperation(r.repo)
    expect(readyOp).toMatchObject({ type: 'merge', heads: [featureHead], message: "Merge branch 'feature'", conflicted: [] })

    const mergeSha = await commit(r.repo, { message: "Merge branch 'feature'" })
    expect(await head(r)).toBe(mergeSha)
    expect(await out(r, ['log', '-1', '--format=%P'])).toBe(`${mainHead} ${featureHead}`)
    expect(await out(r, ['log', '-1', '--format=%s'])).toBe("Merge branch 'feature'")
    expect(await out(r, ['rev-parse', 'HEAD^{tree}'])).toBe(mainTree)
    expect(await r.exists('.git/MERGE_HEAD')).toBe(false)
    expect(await getOperation(r.repo)).toBeNull()
  })

  it('adds a sign-off line for the committer', async () => {
    const r = await staged()
    await commit(r.repo, { message: 'signed off', signoff: true })
    expect(await out(r, ['log', '-1', '--format=%B'])).toBe('signed off\n\nSigned-off-by: Cal Committer <cal@example.com>')
  })

  it('overrides the author and the author date', async () => {
    const r = await staged()
    const author = { name: 'Grace Hopper', email: 'grace@navy.mil' }
    await commit(r.repo, { message: 'dated', author, date: new Date('2020-01-02T03:04:05Z') })
    expect(await out(r, ['log', '-1', '--format=%an <%ae> %at'])).toBe(`Grace Hopper <grace@navy.mil> ${Date.parse('2020-01-02T03:04:05Z') / 1000}`)
    expect(await out(r, ['log', '-1', '--format=%cn <%ce>'])).toBe('Cal Committer <cal@example.com>')

    await r.write('a.txt', 'three\n')
    await r.git(['add', '-A'])
    await commit(r.repo, { message: 'dated string', author, date: '2021-05-06T07:08:09+02:00' })
    expect(await out(r, ['log', '-1', '--format=%at'])).toBe(String(Date.parse('2021-05-06T07:08:09+02:00') / 1000))
  })

  it('runs the hooks unless noVerify is set', async () => {
    const r = await staged()
    const before = await head(r)
    const hooks = path.join(r.dir, '.git', 'hooks')
    await fs.writeFile(path.join(hooks, 'pre-commit'), '#!/bin/sh\ntouch .git/pre-commit-ran\nexit 1\n')
    await fs.writeFile(path.join(hooks, 'commit-msg'), '#!/bin/sh\necho "commit-msg ran" >> .git/hooks-ran\nexit 1\n')
    for (const name of ['pre-commit', 'commit-msg']) await fs.chmod(path.join(hooks, name), 0o755)

    await expect(commit(r.repo, { message: 'blocked' })).rejects.toBeInstanceOf(GitError)
    expect(await r.exists('.git/pre-commit-ran')).toBe(true)
    expect(await head(r)).toBe(before)
    expect(await out(r, ['status', '--porcelain'])).toBe('M  a.txt')

    await commit(r.repo, { message: 'unverified', noVerify: true })
    expect(await r.exists('.git/hooks-ran')).toBe(false)
    expect(await out(r, ['log', '-1', '--format=%s'])).toBe('unverified')
  })

  it('rejects with a plain explanation when git has no identity', async () => {
    const r = await staged()
    const before = await head(r)
    // The helper's identity comes from the environment; take it away and stop git from guessing one.
    await r.git(['config', 'user.useConfigOnly', 'true'])
    r.repo.setEnv({
      ...r.env,
      GIT_AUTHOR_NAME: undefined,
      GIT_AUTHOR_EMAIL: undefined,
      GIT_COMMITTER_NAME: undefined,
      GIT_COMMITTER_EMAIL: undefined,
      EMAIL: undefined,
    })

    const error: unknown = await commit(r.repo, { message: 'anonymous' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GitError)
    expect((error as Error).message).toMatch(/identity/u)
    expect((error as Error).message).not.toContain('Please tell me who you are')
    expect(await head(r)).toBe(before)
    expect(await out(r, ['status', '--porcelain'])).toBe('M  a.txt')
  })
})

describe('getIdentity', () => {
  it('is null until both user.name and user.email are configured', async () => {
    const r = await createTempRepo()
    // Commits work with the helper's environment identity, which is not a config value.
    await r.write('a.txt', 'one\n')
    await r.commit('first')
    expect(await getIdentity(r.repo)).toBeNull()

    await r.git(['config', 'user.name', 'Ada Lovelace'])
    expect(await getIdentity(r.repo)).toBeNull()

    await r.git(['config', 'user.email', 'ada@example.com'])
    expect(await getIdentity(r.repo)).toEqual({ name: 'Ada Lovelace', email: 'ada@example.com' })
  })

  it('is null for an empty value', async () => {
    const r = await createTempRepo()
    await r.git(['config', 'user.name', ''])
    await r.git(['config', 'user.email', 'ada@example.com'])
    expect(await getIdentity(r.repo)).toBeNull()
  })

  it('returns the effective values, so the repository wins over the global config', async () => {
    const r = await createTempRepo()
    await r.git(['config', '--global', 'user.name', 'Global Grace'])
    await r.git(['config', '--global', 'user.email', 'grace@example.com'])
    expect(await getIdentity(r.repo)).toEqual({ name: 'Global Grace', email: 'grace@example.com' })

    await r.git(['config', 'user.name', 'Local Ada'])
    expect(await getIdentity(r.repo)).toEqual({ name: 'Local Ada', email: 'grace@example.com' })
  })
})

describe('checkSmartAmend', () => {
  it('returns ineligible on an unborn repository', async () => {
    const r = await createTempRepo()
    await r.git(['config', 'user.name', 'Ada Author'])
    await r.git(['config', 'user.email', 'ada@example.com'])
    expect(await checkSmartAmend(r.repo)).toEqual({ eligible: false, headSha: null })
  })

  it('returns ineligible for a root commit (zero parents)', async () => {
    const r = await createTempRepo()
    await r.git(['config', 'user.name', 'Ada Author'])
    await r.git(['config', 'user.email', 'ada@example.com'])
    await r.write('a.txt', 'one\n')
    const rootSha = await r.commit('initial')
    expect(await checkSmartAmend(r.repo)).toEqual({ eligible: false, headSha: rootSha })
  })

  it('returns eligible for a single-parent unpushed commit authored by the current identity', async () => {
    const r = await createTempRepo()
    await r.git(['config', 'user.name', 'Ada Author'])
    // Verify case-insensitive email matching too.
    await r.git(['config', 'user.email', 'ADA@EXAMPLE.COM'])
    await r.write('a.txt', 'one\n')
    await r.commit('initial')
    await r.write('a.txt', 'two\n')
    const secondSha = await r.commit('wip feature\n\nmore details')

    expect(await checkSmartAmend(r.repo)).toEqual({
      eligible: true,
      headSha: secondSha,
      headMessage: 'wip feature\n\nmore details',
    })
  })

  it('returns ineligible when git identity is not configured or does not match HEAD author', async () => {
    const r = await createTempRepo()
    await r.write('a.txt', 'one\n')
    await r.commit('initial')
    await r.write('a.txt', 'two\n')
    const secondSha = await r.commit('second')

    // No user.name / user.email configured.
    expect(await checkSmartAmend(r.repo)).toEqual({ eligible: false, headSha: secondSha })

    // Different author configured.
    await r.git(['config', 'user.name', 'Grace Hopper'])
    await r.git(['config', 'user.email', 'grace@example.com'])
    expect(await checkSmartAmend(r.repo)).toEqual({ eligible: false, headSha: secondSha })
  })

  it('returns ineligible for a merge commit (two parents)', async () => {
    const r = await createTempRepo()
    await r.git(['config', 'user.name', 'Ada Author'])
    await r.git(['config', 'user.email', 'ada@example.com'])
    await r.write('a.txt', 'base\n')
    await r.commit('base')
    const mainBranch = await out(r, ['branch', '--show-current'])

    await r.git(['checkout', '-q', '-b', 'feature'])
    await r.write('b.txt', 'feature\n')
    await r.commit('feature work')

    await r.git(['checkout', '-q', mainBranch])
    await r.write('c.txt', 'main\n')
    await r.commit('main work')

    await r.git(['merge', '--no-ff', '-m', 'Merge feature', 'feature'])
    const mergeSha = await head(r)
    expect(await checkSmartAmend(r.repo)).toEqual({ eligible: false, headSha: mergeSha })
  })

  it('returns ineligible when HEAD is contained in a remote-tracking branch', async () => {
    const remote = await createTempRepo({ bare: true })
    const r = await createTempRepo()
    await r.git(['config', 'user.name', 'Ada Author'])
    await r.git(['config', 'user.email', 'ada@example.com'])
    await r.git(['remote', 'add', 'origin', remote.dir])

    await r.write('a.txt', 'one\n')
    await r.commit('initial')
    await r.write('a.txt', 'two\n')
    const pushedSha = await r.commit('second')
    await r.git(['push', '-q', '-u', 'origin', 'HEAD'])

    // HEAD is in origin/main -> ineligible.
    expect(await checkSmartAmend(r.repo)).toEqual({ eligible: false, headSha: pushedSha })

    // A new local commit on top is not in origin/main -> eligible again.
    await r.write('a.txt', 'three\n')
    const localSha = await r.commit('third unpushed')
    expect(await checkSmartAmend(r.repo)).toEqual({
      eligible: true,
      headSha: localSha,
      headMessage: 'third unpushed',
    })
  })
})
